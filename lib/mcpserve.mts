import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { unlinkSync, writeFileSync } from "node:fs";
import { getWorkflowDetails, MCP_PATH, type McpClient } from "./mcp.mts";
import type { Mirror } from "./mirror.mts";
import type { Log } from "./types.mts";
import { type DanglingRef, danglingNodeRefs, describeDanglingRefs } from "./validate.mts";

export const PROXY_STATE_FILE = ".decanter-proxy.json";

export const DEFAULT_GUARD_PORT = 5680;

const MAX_BODY_BYTES = 10 * 1024 * 1024;

export const JSCODE_BLOCK_TEXT =
  "blocked by the n8n-decanter guard-proxy: Code-node source (jsCode) is managed as files in this repo. " +
  "Edit the node's file under workflows/<workflow>/code/ and run `n8n-decanter push` (or ask the user to). " +
  "Structure operations (wiring, parameters other than jsCode, renames, new non-code fields) pass through normally — " +
  "note that a renameNode op rewrites the node name and connections only, leaving every $('Old Name') reference to you.";

export interface GuardProxyHandle {
  url: string;
  secret: string;
  port: number;
  close: () => Promise<void>;
}

export function containsJsCodeKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsJsCodeKey);
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "jsCode") return true;
      if (containsJsCodeKey(v)) return true;
    }
  }
  return false;
}

/**
 * True when any `update_workflow` operation writes Code-node source. Two
 * routes, both covered (verified against n8n 2.30.7's update_workflow op
 * vocabulary): a `jsCode` **key** anywhere in the args (`updateNodeParameters`
 * with a `parameters.jsCode`, `addNode` with `node.parameters.jsCode`, or a
 * `setNodeParameter` whose `value` is an object carrying `jsCode`), AND a
 * `setNodeParameter` whose JSON-Pointer `path` targets `jsCode` with the code
 * in a scalar `value` — where "jsCode" appears only as a path string, not a
 * key. The op vocabulary is still not enumerated (only these two write
 * routes matter); the check is deliberately conservative — a path merely
 * mentioning jsCode is blocked.
 */
export function writesJsCode(args: unknown): boolean {
  if (containsJsCodeKey(args)) return true;
  const ops = (args as { operations?: unknown })?.operations;
  if (!Array.isArray(ops)) return false;
  return ops.some((op) => {
    if (op === null || typeof op !== "object") return false;
    const { type, path } = op as { type?: unknown; path?: unknown };
    return type === "setNodeParameter" && typeof path === "string" && /jscode/i.test(path);
  });
}

export function guardMessage(msg: Record<string, unknown>): Record<string, unknown> | null {
  if (msg.method !== "tools/call") return null;
  const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
  if (params?.name !== "update_workflow") return null;
  if (!writesJsCode(params.arguments)) return null;
  const result = { content: [{ type: "text", text: JSON.stringify({ error: JSCODE_BLOCK_TEXT }) }], isError: true };
  return { jsonrpc: "2.0", id: (msg as { id?: unknown }).id ?? null, result };
}

export function publishTargetId(msg: Record<string, unknown>): string | null {
  if (msg.method !== "tools/call") return null;
  const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
  if (params?.name !== "publish_workflow") return null;
  const id = (params.arguments as { workflowId?: unknown } | undefined)?.workflowId;
  return typeof id === "string" && id !== "" ? id : null;
}

export async function guardPublish(
  msg: Record<string, unknown>,
  mcp: McpClient,
  log: Log,
): Promise<Record<string, unknown> | null> {
  const id = publishTargetId(msg);
  if (id === null) return null;
  const refuse = (text: string): Record<string, unknown> => ({
    jsonrpc: "2.0",
    id: (msg as { id?: unknown }).id ?? null,
    result: { content: [{ type: "text", text: JSON.stringify({ error: text }) }], isError: true },
  });
  let dangling: DanglingRef[];
  try {
    dangling = danglingNodeRefs((await getWorkflowDetails(mcp, id)).nodes);
  } catch (err) {
    log.warn(`could not verify ${id} before publish — refusing (fail closed)`);
    return refuse(
      `blocked by the n8n-decanter guard-proxy: could not read ${id} to check it before publishing, so it was NOT published. ` +
        `This says nothing about the workflow — the check itself failed: ${(err as Error).message}`,
    );
  }
  if (dangling.length === 0) return null;
  log.warn(`blocked publish_workflow for ${id} — ${dangling.length} dangling reference(s) on the draft`);
  return refuse(
    [
      `blocked by the n8n-decanter guard-proxy: ${dangling.length} dangling reference(s) on the draft of ${id} would go live.`,
      ...describeDanglingRefs(dangling),
      `then re-check with: n8n-decanter test ${id}`,
    ].join("\n"),
  );
}

export function logToolCall(msg: Record<string, unknown>, log: Log): void {
  if (msg.method !== "tools/call") return;
  const name = (msg.params as { name?: unknown } | undefined)?.name;
  if (typeof name === "string" && name !== "") log.info(`guard: forwarded ${name}`);
}

export function mirrorTargetId(msg: Record<string, unknown>): string | null {
  if (msg.method !== "tools/call") return null;
  const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
  if (params?.name !== "update_workflow") return null;
  if (writesJsCode(params.arguments)) return null;
  const id = (params.arguments as { workflowId?: unknown } | undefined)?.workflowId;
  return typeof id === "string" && id !== "" ? id : null;
}

export function attachMirrorNotices<T>(msg: T, take: () => string[]): T {
  const record = msg as unknown as { result?: { content?: unknown; isError?: unknown } };
  const content = record?.result?.content;
  if (!Array.isArray(content) || record.result?.isError === true) return msg;
  const first = content.find((c) => (c as { type?: unknown })?.type === "text") as { text?: unknown } | undefined;
  if (first === undefined || typeof first.text !== "string") return msg;
  const notices = take();
  if (notices.length === 0) return msg;
  first.text = `${first.text}\n\n${notices.join("\n\n")}`;
  return msg;
}

export async function startGuardProxy(
  { mcp, host, configDir, port = DEFAULT_GUARD_PORT, mirror, log }: { mcp: McpClient; host: string; configDir: string; port?: number; mirror?: Mirror; log: Log },
): Promise<GuardProxyHandle> {
  const secret = randomBytes(24).toString("base64url");
  const upstream = host + MCP_PATH;

  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${secret}`) {
        return void res.writeHead(401, { "content-type": "text/plain" }).end("guard-proxy: bad or missing session secret — restart your agent with the secret `mcp serve` printed");
      }
      if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
        return void res.writeHead(405).end();
      }

      let body: Buffer | undefined;
      const mirrorIds: string[] = [];
      if (req.method === "POST") {
        // Classic event reading, not for-await: on an oversized body we answer
        // 413 while DRAINING the rest — destroying the socket mid-upload would
        // reset the connection before the client can read the response.
        const read = await new Promise<{ kind: "ok"; body: Buffer } | { kind: "toobig" } | { kind: "err" }>((resolve) => {
          const chunks: Buffer[] = [];
          let size = 0;
          let done = false;
          const finish = (r: { kind: "ok"; body: Buffer } | { kind: "toobig" } | { kind: "err" }) => {
            if (!done) {
              done = true;
              resolve(r);
            }
          };
          req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) finish({ kind: "toobig" });
            else if (!done) chunks.push(chunk);
          });
          req.on("end", () => finish({ kind: "ok", body: Buffer.concat(chunks) }));
          req.on("error", () => finish({ kind: "err" }));
        });
        if (read.kind === "toobig") {
          return void res.writeHead(413, { "content-type": "text/plain" }).end("guard-proxy: request body too large");
        }
        if (read.kind === "err") return void res.writeHead(400).end();
        body = read.body;

        let parsed: unknown;
        try {
          parsed = JSON.parse(body.toString("utf8"));
        } catch {
          return void res.writeHead(403, { "content-type": "text/plain" }).end("guard-proxy: unparseable JSON-RPC body — refusing to forward (fail closed)");
        }
        const messages = Array.isArray(parsed) ? parsed : [parsed];
        for (const msg of messages) {
          if (msg === null || typeof msg !== "object") {
            return void res.writeHead(403, { "content-type": "text/plain" }).end("guard-proxy: malformed JSON-RPC message — refusing to forward (fail closed)");
          }
          const record = msg as Record<string, unknown>;
          const blocked = guardMessage(record);
          if (blocked !== null) {
            log.warn(`blocked a jsCode write (update_workflow) — pointed the agent at the file + push flow`);
            return void res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify(Array.isArray(parsed) ? [blocked] : blocked));
          }
          const publishBlocked = await guardPublish(record, mcp, log);
          if (publishBlocked !== null) {
            return void res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify(Array.isArray(parsed) ? [publishBlocked] : publishBlocked));
          }
          logToolCall(record, log);
          const target = mirror ? mirrorTargetId(record) : null;
          if (target !== null) mirrorIds.push(target);
        }
      }

      let upstreamRes: Response;
      try {
        for (let attempt = 0; ; attempt++) {
          const auth = await mcp.authHeaders(attempt > 0);
          upstreamRes = await fetch(upstream, {
            method: req.method,
            headers: {
              ...auth,
              ...(req.headers["content-type"] !== undefined && { "content-type": req.headers["content-type"] }),
              accept: req.headers.accept ?? "application/json, text/event-stream",
              ...(req.headers["mcp-session-id"] !== undefined && { "mcp-session-id": String(req.headers["mcp-session-id"]) }),
              ...(req.headers["mcp-protocol-version"] !== undefined && { "mcp-protocol-version": String(req.headers["mcp-protocol-version"]) }),
            },
            body: body === undefined ? undefined : new Uint8Array(body),
          });
          if (upstreamRes.status !== 401 || attempt > 0 || !mcp.canRefresh) break;
        }
      } catch (err) {
        log.warn(`upstream request failed: ${(err as Error).message}`);
        return void res.writeHead(502, { "content-type": "text/plain" }).end(`guard-proxy: upstream n8n unreachable (${(err as Error).message})`);
      }

      const headers: Record<string, string> = {};
      for (const name of ["content-type", "mcp-session-id"]) {
        const value = upstreamRes.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      res.writeHead(upstreamRes.status, headers);
      for (const id of mirrorIds) mirror?.schedule(id);
      if (upstreamRes.body === null) return void res.end();
      Readable.fromWeb(upstreamRes.body as import("node:stream/web").ReadableStream).pipe(res);
    })().catch((err) => {
      log.warn(`guard-proxy request failed: ${(err as Error).message}`);
      if (!res.headersSent) res.writeHead(500).end();
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const actualPort = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${actualPort}${MCP_PATH}`;
  log.info(`guard: ready — forwarding all n8n MCP tools to ${host}, blocking jsCode writes in update_workflow`);

  const stateFile = path.join(configDir, PROXY_STATE_FILE);
  try {
    writeFileSync(stateFile, JSON.stringify({ url, secret, pid: process.pid }, null, 2) + "\n", { mode: 0o600 });
  } catch (err) {
    log.warn(`could not write ${PROXY_STATE_FILE} (${(err as Error).message}) — the config-drift hook won't find the proxy`);
  }

  return {
    url,
    secret,
    port: actualPort,
    close: async () => {
      try {
        unlinkSync(stateFile);
      } catch {
      }
      await mirror?.drain();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
