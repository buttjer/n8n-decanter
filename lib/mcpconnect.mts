import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { AUTH_MODE_ENV } from "./config.mts";
import { MCP_PATH, type McpClient, PROTOCOL_VERSION } from "./mcp.mts";
import { attachMirrorNotices, guardMessage, guardPublish, logToolCall, mirrorTargetId } from "./mcpserve.mts";
import type { Mirror } from "./mirror.mts";
import type { Log } from "./types.mts";

const PARSE_ERROR = -32700;
const UPSTREAM_ERROR = -32001;

interface StdioGuardOptions {
  mcp: McpClient;
  host: string;
  timeoutMs: number;
  mirror?: Mirror;
  log: Log;
  input?: Readable;
  output?: Writable;
}

function rpcError(id: unknown, code: number, text: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message: text } };
}

function initializeRequest(unit: unknown): Record<string, unknown> | null {
  if (unit === null || typeof unit !== "object" || Array.isArray(unit)) return null;
  const msg = unit as Record<string, unknown>;
  return msg.method === "initialize" && msg.id !== undefined ? msg : null;
}

/**
 * The handshake the guard answers with when n8n cannot be reached.
 *
 * An error here is fatal to the whole session: an MCP client that gets no
 * `serverInfo` tears the connection down and never makes the tool call whose
 * failure it could have reported. So the guard — which is itself the server the
 * agent spawned, and is running fine — completes the handshake with its own
 * identity, and the unreachable instance surfaces on the first forwarded call.
 * No capability beyond `tools` is claimed: everything else is n8n's to answer.
 */
function localInitializeResult(request: Record<string, unknown>): Record<string, unknown> {
  const params = (request.params ?? {}) as { protocolVersion?: unknown };
  return {
    jsonrpc: "2.0",
    id: request.id ?? null,
    result: {
      protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "n8n-decanter guard", version: "0" },
    },
  };
}

export async function runStdioGuard({ mcp, host, timeoutMs, mirror, log, input = process.stdin, output = process.stdout }: StdioGuardOptions): Promise<void> {
  const upstream = host + MCP_PATH;
  let sessionId: string | undefined;

  log.info(`guard: ready — forwarding all n8n MCP tools to ${host}, blocking jsCode writes in update_workflow`);

  const emit = (message: unknown): void => {
    output.write(`${JSON.stringify(attachMirrorNotices(message, () => mirror?.takeNotices() ?? []))}\n`);
  };

  /**
   * A handshake this guard answered itself because n8n was down. n8n never saw
   * it, so the HTTP session is uninitialized — it has to be replayed before the
   * next forward, or every later call rides a session n8n never opened.
   */
  let deferredHandshake: unknown = null;

  type Attempt = { ok: true; text: string; sse: boolean } | { ok: false; detail: string };

  const attempt = async (unit: unknown): Promise<Attempt> => {
    let res: Response;
    let refreshed = false;
    let rateRetries = 0;
    try {
      for (;;) {
        const auth = await mcp.authHeaders(refreshed);
        res = await fetch(upstream, {
          method: "POST",
          headers: {
            ...auth,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(sessionId !== undefined && { "mcp-session-id": sessionId }),
          },
          body: JSON.stringify(unit),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 401 && mcp.canRefresh && !refreshed) {
          refreshed = true;
          await res.text().catch(() => {});
          continue;
        }
        if (res.status === 429 && rateRetries < 3) {
          rateRetries++;
          const retryAfter = Number(res.headers.get("retry-after"));
          const delayMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 310_000) : Math.min(1000 * 2 ** (rateRetries - 1), 8000);
          if (delayMs > 5000) log.warn(`n8n rate-limited the MCP endpoint (429) — waiting ${Math.round(delayMs / 1000)}s before retrying`);
          await res.text().catch(() => {});
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        break;
      }
    } catch (err) {
      const name = (err as Error).name;
      const reason = name === "TimeoutError" || name === "AbortError" ? `no response within ${timeoutMs / 1000}s` : (err as Error).message;
      log.warn(`upstream request failed: ${reason}`);
      return { ok: false, detail: `n8n unreachable through the decanter guard (${reason}) — is ${host} up?` };
    }

    const sid = res.headers.get("mcp-session-id");
    if (sid !== null) sessionId = sid;
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      const detail = res.status === 401
        ? mcp.authKind === "upstream"
          ? `n8n rejected the request (401) — decanter sent no MCP credential by design (${AUTH_MODE_ENV}=upstream) and the upstream auth proxy in front of ${host} did not attach a valid one. This is NOT a missing-setup error, and \`n8n-decanter init\` cannot fix it: fix the proxy's credential.`
          : "n8n rejected decanter's existing MCP credentials (401) — they are configured but no longer valid. Mint a fresh token in n8n (Settings → MCP) and update N8N_MCP_TOKEN, or re-run `n8n-decanter init` for OAuth. This is NOT a missing-setup error."
        : res.status === 403
          ? `n8n refused the request (403)${text !== "" ? `: ${text.slice(0, 200)}` : ""} — MCP access is switched off for this instance (n8n → Settings → MCP), or this token's user lacks access`
          : `n8n answered ${res.status} ${res.statusText}${text !== "" ? `: ${text.slice(0, 300)}` : ""}`;
      log.warn(detail);
      return { ok: false, detail };
    }
    return { ok: true, text, sse: (res.headers.get("content-type") ?? "").includes("text/event-stream") };
  };

  const forward = async (unit: unknown, ids: unknown[]): Promise<void> => {
    // Replay a handshake n8n never saw, so a recovered instance does not answer
    // every later call with "session not initialized". Failure is not reported
    // here — the real message follows and carries the error to the caller.
    if (deferredHandshake !== null && sessionId === undefined) {
      if ((await attempt(deferredHandshake)).ok) {
        deferredHandshake = null;
        await attempt({ jsonrpc: "2.0", method: "notifications/initialized" });
        log.info(`guard: reached ${host} — the handshake answered locally is now live upstream`);
      }
    }

    const result = await attempt(unit);
    if (!result.ok) {
      const handshake = initializeRequest(unit);
      if (handshake !== null) {
        deferredHandshake = unit;
        log.warn(`guard: n8n did not answer the handshake — completing it locally so the session survives; tool calls will report: ${result.detail}`);
        return emit(localInitializeResult(handshake));
      }
      for (const id of ids) emit(rpcError(id, UPSTREAM_ERROR, result.detail));
      return;
    }
    if (result.text === "") return;
    if (result.sse) {
      for (const line of result.text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try {
          emit(JSON.parse(line.slice(5).trim()));
        } catch {
        }
      }
      return;
    }
    try {
      emit(JSON.parse(result.text));
    } catch {
      const detail = `n8n answered 200 with non-JSON content — is ${host} really your n8n instance (captive portal, proxy)?`;
      for (const id of ids) emit(rpcError(id, UPSTREAM_ERROR, detail));
    }
  };

  const handleLine = async (line: string): Promise<void> => {
    if (line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return emit(rpcError(null, PARSE_ERROR, "decanter guard: unparseable JSON-RPC line — refusing to forward (fail closed)"));
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const ids: unknown[] = [];
    const mirrorIds: string[] = [];
    for (const msg of messages) {
      if (msg === null || typeof msg !== "object") {
        return emit(rpcError(null, PARSE_ERROR, "decanter guard: malformed JSON-RPC message — refusing to forward (fail closed)"));
      }
      const record = msg as Record<string, unknown>;
      const blocked = guardMessage(record);
      if (blocked !== null) {
        log.warn("blocked a jsCode write (update_workflow) — pointed the agent at the file + push flow");
        return emit(Array.isArray(parsed) ? [blocked] : blocked);
      }
      const publishBlocked = await guardPublish(record, mcp, log);
      if (publishBlocked !== null) return emit(Array.isArray(parsed) ? [publishBlocked] : publishBlocked);
      logToolCall(record, log);
      if (record.id !== undefined) ids.push(record.id);
      const target = mirror ? mirrorTargetId(record) : null;
      if (target !== null) mirrorIds.push(target);
    }
    await forward(parsed, ids);
    for (const id of mirrorIds) mirror?.schedule(id);
  };

  let queue: Promise<void> = Promise.resolve();
  const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  await new Promise<void>((resolve) => {
    rl.on("line", (line) => {
      queue = queue.then(() => handleLine(line)).catch((err: Error) => log.warn(`guard error: ${err.message}`));
    });
    rl.on("close", () => resolve());
  });
  await queue;
  await mirror?.drain();
}
