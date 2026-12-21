import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AUTH_MODE_ENV, HOST_UNSET } from "./config.mts";
import { credentialFile } from "./git.mts";
import type { AuthMode, Log, Workflow } from "./types.mts";
import { CODE_NODE_TYPE } from "./util.mts";

export const MCP_PATH = "/mcp-server/http";
export const AUTH_FILE = ".decanter-auth.json";
export const PROTOCOL_VERSION = "2025-03-26";

export const ENABLE_MCP_HINT = 'enable MCP access from the workflow card in the n8n workflows list (⋯ menu), or from the workflow settings, then retry';

export const NOT_PULLED_HINT = `pull it first, and \`pull\` needs the workflow opted into MCP: ${ENABLE_MCP_HINT}`;

export interface McpWorkflowSummary {
  id: string;
  name: string | null;
  active: boolean | null;
  availableInMCP: boolean;
  updatedAt?: string | null;
  [key: string]: unknown;
}

export interface McpUpdateSummary {
  workflowId: string;
  name: string;
  nodeCount: number;
  appliedOperations: number;
  validationWarnings: unknown[];
  [key: string]: unknown;
}

export type McpOperation =
  | { type: "updateNodeParameters"; nodeName: string; parameters: Record<string, unknown> }
  | { type: "renameNode"; oldName: string; newName: string }
  | { type: "addNode"; node: { id?: string; name: string; type: string; typeVersion: number; position?: [number, number]; parameters?: Record<string, unknown> } }
  | { type: "setWorkflowMetadata"; name?: string; description?: string };

export class McpToolError extends Error {
  constructor(tool: string, text: string) {
    super(`${tool}: ${text}`);
    this.name = "McpToolError";
  }
}

export function isUnavailableInMcp(err: unknown): boolean {
  return err instanceof Error && /not available in MCP/i.test(err.message);
}

/**
 * The tools decanter calls that n8n RENAMED, current name first. n8n 2.34.0
 * renamed them (n8n-io/n8n#34347) and kept no alias, so each name works on
 * one side of that release only: the old one fails "Tool get_execution not
 * found" on 2.34+ (#327), the new one fails the same way on everything older.
 * Source-verified 2026-10-21: old names on n8n@2.33.7, new names from
 * n8n@2.34.0 through n8n@2.44.5. Every other tool decanter calls kept its name.
 */
export const MCP_TOOL = {
  getExecution: ["get_workflow_execution", "get_execution"],
  searchExecutions: ["search_workflow_executions", "search_executions"],
  preparePinData: ["prepare_workflow_pin_data", "prepare_test_pin_data"],
} as const satisfies Record<string, readonly [string, ...string[]]>;

/**
 * The SDK's unknown-tool answer names the tool, so the match is per name: a
 * real tool's own "… not found" (an execution, a node) never reads as this.
 * Covers both carriers — a JSON-RPC error and an `isError` result.
 */
function isToolNotFound(err: unknown, name: string): boolean {
  return err instanceof Error && new RegExp(`\\bTool ${name} not found\\b`).test(err.message);
}

const resolvedToolName = new WeakMap<McpClient, Map<string, string>>();

export async function callToolByAnyName<T = Record<string, unknown>>(mcp: McpClient, names: readonly [string, ...string[]], args: Record<string, unknown>): Promise<T> {
  const cache = resolvedToolName.get(mcp) ?? new Map<string, string>();
  resolvedToolName.set(mcp, cache);
  const known = cache.get(names[0]);
  if (known !== undefined) return mcp.callTool<T>(known, args);
  let lastErr: unknown;
  for (const name of names) {
    try {
      const out = await mcp.callTool<T>(name, args);
      cache.set(names[0], name);
      return out;
    } catch (err) {
      if (!isToolNotFound(err, name)) {
        if (err instanceof McpToolError) cache.set(names[0], name);
        throw err;
      }
      lastErr = err;
    }
  }
  throw lastErr;
}

export interface McpAuthFile {
  host: string;
  clientId: string;
  refreshToken: string;
  accessToken?: string;
  accessTokenExpiresAt?: string;
}

export type McpAuth =
  | { kind: "bearer"; token: string }
  | { kind: "oauth"; file: string; data: McpAuthFile }
  | { kind: "upstream" };

export function authFilePath(configDir: string): string {
  return path.join(configDir, AUTH_FILE);
}

export function readAuthFilePath(configDir: string): string {
  return credentialFile(configDir, AUTH_FILE);
}

export function readAuthFile(configDir: string): McpAuthFile | null {
  const file = readAuthFilePath(configDir);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as McpAuthFile;
  } catch (err) {
    throw new Error(`corrupt ${AUTH_FILE} (${(err as Error).message}) — delete it and re-run: n8n-decanter init`);
  }
}

function persistAuthFile(file: string, data: McpAuthFile): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function writeAuthFile(configDir: string, data: McpAuthFile): void {
  persistAuthFile(authFilePath(configDir), data);
}

export function resolveMcpAuth(configDir: string, host: string, log?: Log, authMode: AuthMode = "credentials"): McpAuth | null {
  if (authMode === "upstream") {
    const stale = [process.env.N8N_MCP_TOKEN ? "N8N_MCP_TOKEN" : "", existsSync(readAuthFilePath(configDir)) ? AUTH_FILE : ""].filter((s) => s !== "");
    if (stale.length > 0) log?.warn(`${AUTH_MODE_ENV}=upstream — ignoring ${stale.join(" and ")}; decanter sends no MCP credential and the upstream auth proxy attaches one`);
    return { kind: "upstream" };
  }
  const token = process.env.N8N_MCP_TOKEN ?? "";
  if (token !== "") return { kind: "bearer", token };
  const file = readAuthFilePath(configDir);
  const data = readAuthFile(configDir);
  if (!data) return null;
  if (data.host !== host) {
    log?.warn(`${AUTH_FILE} was minted for ${data.host}, not ${host} — ignoring it; re-run: n8n-decanter init`);
    return null;
  }
  if (file !== authFilePath(configDir)) log?.info(`${AUTH_FILE}: using the main checkout's copy — ${file}`);
  return { kind: "oauth", file, data };
}

const RATE_LIMIT_RETRIES = 5;

/**
 * The wait after a 429. Honor `Retry-After` up to n8n's verified 5-minute
 * window (a bogus header must not stall longer); the cap must NOT be shorter
 * than the window, or a burst-heavy run gives up inside it (smoke-proven
 * regression). Without a header, exponential over the TOTAL retry count.
 *
 * Shared by `#rpc` and the OAuth endpoints (Plan 87) so the two cannot drift:
 * the token endpoint had no backoff at all, which is why a throttled refresh
 * reached the user as a dead session.
 */
function rateLimitDelayMs(res: Response, retryCount: number): number {
  const retryAfter = Number(res.headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 310_000);
  return Math.min(1000 * 2 ** (retryCount - 1), 8000);
}

export interface RetryOpts {
  sleep?: (ms: number) => Promise<void>;
  log?: Log;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * `fetch` with the 429 backoff. The timeout signal is rebuilt per attempt —
 * one `AbortSignal.timeout` created up front would already be spent by the
 * time a retry goes out, turning a survivable rate-limit into a timeout.
 */
async function fetchRateLimited(url: string, init: RequestInit, timeoutMs: number, what: string, opts?: RetryOpts): Promise<Response> {
  const sleep = opts?.sleep ?? realSleep;
  let retries = 0;
  for (;;) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (res.status !== 429 || retries >= RATE_LIMIT_RETRIES) return res;
    retries++;
    const delayMs = rateLimitDelayMs(res, retries);
    if (delayMs > 5000) opts?.log?.warn(`n8n rate-limited ${what} (429) — waiting ${Math.round(delayMs / 1000)}s before retrying`);
    await res.text().catch(() => {});
    await sleep(delayMs);
  }
}

interface OAuthDiscovery {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  [key: string]: unknown;
}

/**
 * OAuth discovery, with every endpoint re-based onto `host`: an instance
 * behind a proxy (or a Docker container) advertises its own idea of its URL,
 * which may not be reachable from here — the paths are what matters.
 */
export async function oauthDiscovery(host: string, timeoutMs: number, opts?: RetryOpts): Promise<OAuthDiscovery> {
  const res = await fetchRateLimited(`${host}/.well-known/oauth-authorization-server`, {}, timeoutMs, "OAuth discovery", opts);
  if (!res.ok) {
    throw new Error(`OAuth discovery failed (${res.status}) — is MCP access enabled on ${host}? (n8n Settings → MCP; needs n8n ≥ ~2.20)`);
  }
  const raw = (await res.json()) as OAuthDiscovery;
  const rebase = (u: string): string => {
    try {
      return host + new URL(u).pathname;
    } catch {
      return u;
    }
  };
  return {
    ...raw,
    authorization_endpoint: rebase(raw.authorization_endpoint),
    token_endpoint: rebase(raw.token_endpoint),
    registration_endpoint: rebase(raw.registration_endpoint),
  };
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: string;
}

function refreshErrorMessage(reason: string): string {
  if (reason === "invalid_grant") {
    return `MCP session expired (invalid_grant — the stored refresh token is spent or was revoked) — re-run: n8n-decanter init --reauth`;
  }
  if (reason === "HTTP 429") {
    return `n8n is rate-limiting the OAuth token endpoint (429) — your credentials are fine; wait for the limit to reset (n8n's window is 5 minutes) and run the command again`;
  }
  return `MCP token refresh failed (${reason}) — this does not mean your credentials are spent; retry, and check that n8n is reachable and MCP access is still enabled`;
}

export class TokenRefreshError extends Error {
  reason: string;
  constructor(reason: string) {
    super(refreshErrorMessage(reason));
    this.name = "TokenRefreshError";
    this.reason = reason;
  }
}

/**
 * `fallbackRefreshToken` covers a server that answers a refresh grant without
 * rotating (no `refresh_token` in the body) — keep using the old one instead
 * of persisting the literal string "undefined" (the pre-Plan-33 failure).
 */
function tokensFromResponse(body: Record<string, unknown>, fallbackRefreshToken?: string): OAuthTokens {
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 3600;
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : fallbackRefreshToken;
  if (typeof body.access_token !== "string" || refreshToken === undefined) {
    throw new TokenRefreshError("malformed token response");
  }
  return {
    accessToken: body.access_token,
    refreshToken,
    accessTokenExpiresAt: new Date(Date.now() + (expiresIn - 60) * 1000).toISOString(),
  };
}

/**
 * Redeem the refresh token. n8n ROTATES it — the old token is invalid the
 * moment this succeeds, so the caller must persist the returned one before
 * doing anything else. An `invalid_grant` means the stored token was already
 * used (or revoked) — the client treats that as a possibly-lost refresh race
 * (see `#refresh`) before surfacing the re-init guidance.
 */
export async function refreshAccessToken(host: string, clientId: string, refreshToken: string, timeoutMs: number, opts?: RetryOpts): Promise<OAuthTokens> {
  const { token_endpoint } = await oauthDiscovery(host, timeoutMs, opts);
  const res = await fetchRateLimited(
    token_endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
    },
    timeoutMs,
    "the OAuth token endpoint",
    opts,
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    const reason = typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
    throw new TokenRefreshError(reason);
  }
  return tokensFromResponse(body, refreshToken);
}

export async function exchangeAuthorizationCode(
  host: string,
  { clientId, code, redirectUri, codeVerifier }: { clientId: string; code: string; redirectUri: string; codeVerifier: string },
  timeoutMs: number,
): Promise<OAuthTokens> {
  const { token_endpoint } = await oauthDiscovery(host, timeoutMs);
  const res = await fetch(token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: codeVerifier }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    const reason = typeof body.error === "string" ? body.error : `HTTP ${res.status}`;
    throw new Error(`OAuth token exchange failed (${reason})`);
  }
  try {
    return tokensFromResponse(body);
  } catch {
    throw new Error("OAuth token exchange failed (no refresh token in the response)");
  }
}

/** RFC 7591 dynamic client registration (public client, PKCE-only). */
export async function registerOAuthClient(host: string, redirectUri: string, timeoutMs: number): Promise<string> {
  const { registration_endpoint } = await oauthDiscovery(host, timeoutMs);
  const res = await fetch(registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "n8n-decanter",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json().catch(() => ({}))) as { client_id?: string };
  if (!res.ok || typeof body.client_id !== "string") {
    throw new Error(`OAuth client registration failed (HTTP ${res.status})`);
  }
  return body.client_id;
}

export async function runOAuthConsent(
  host: string,
  { log, openBrowser, timeoutMs = 30_000, consentTimeoutMs = 300_000 }: { log: Log; openBrowser?: (url: string) => void; timeoutMs?: number; consentTimeoutMs?: number },
): Promise<{ clientId: string; tokens: OAuthTokens }> {
  const { createServer } = await import("node:http");
  const { createHash, randomBytes } = await import("node:crypto");

  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as import("node:net").AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  try {
    const clientId = await registerOAuthClient(host, redirectUri, timeoutMs);
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const { authorization_endpoint } = await oauthDiscovery(host, timeoutMs);
    const authorizeUrl = `${authorization_endpoint}?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    })}`;

    const code = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for the browser consent — re-run init (or set N8N_MCP_TOKEN instead)")), consentTimeoutMs);
      server.on("request", (req, res) => {
        const url = new URL(req.url ?? "/", redirectUri);
        if (url.pathname !== "/callback") return void res.writeHead(404).end();
        const err = url.searchParams.get("error");
        const got = url.searchParams.get("code");
        const ok = err === null && got !== null && url.searchParams.get("state") === state;
        res.writeHead(ok ? 200 : 400, { "content-type": "text/html" })
          .end(ok
            ? "<h1>n8n-decanter is connected</h1><p>You can close this tab and return to the terminal.</p>"
            : `<h1>Authorization failed</h1><p>${err ?? "bad state/code"} — return to the terminal and retry.</p>`);
        clearTimeout(timer);
        if (ok) resolve(got);
        else reject(new Error(`browser consent failed (${err ?? "state mismatch"})`));
      });
    });

    log.info(`opening the n8n consent page in your browser — approve access for n8n-decanter`);
    log.info(`  (no browser here? open this URL yourself: ${authorizeUrl})`);
    if (process.env.DECANTER_NO_BROWSER !== "1") openBrowser?.(authorizeUrl);
    const tokens = await exchangeAuthorizationCode(host, { clientId, code: await code, redirectUri, codeVerifier: verifier }, timeoutMs);
    return { clientId, tokens };
  } finally {
    server.close();
  }
}

export function openBrowserCommand(url: string): void {
  import("node:child_process").then(({ spawn }) => {
    const [cmd, args] = process.platform === "darwin"
      ? ["open", [url]] as const
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]] as const
        : ["xdg-open", [url]] as const;
    spawn(cmd, [...args], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  });
}

export class McpClient {
  #host: string;
  #timeoutMs: number;
  #auth: McpAuth;
  #log?: Log;
  #sessionId: string | undefined;
  #rpcId = 0;
  #initialized: Promise<void> | undefined;
  #refreshInFlight: Promise<string> | undefined;
  #sleep: (ms: number) => Promise<void>;

  constructor({ host, auth, requestTimeoutMs = 30_000, log, sleep }: { host: string; auth: McpAuth; requestTimeoutMs?: number; log?: Log; sleep?: (ms: number) => Promise<void> }) {
    this.#host = host;
    this.#auth = auth;
    this.#timeoutMs = requestTimeoutMs;
    this.#log = log;
    this.#sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async callTool<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
    await this.#ensureInitialized();
    const result = (await this.#rpc("tools/call", { name, arguments: args })) as {
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: unknown;
      isError?: boolean;
    };
    const text = result.content?.find((c) => c.type === "text")?.text ?? "";
    if (result.isError === true) {
      let message = text;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (typeof parsed.error === "string") message = parsed.error;
      } catch {
      }
      throw new McpToolError(name, message);
    }
    if (result.structuredContent !== undefined) return result.structuredContent as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return { text } as T;
    }
  }

  #ensureInitialized(): Promise<void> {
    this.#initialized ??= (async () => {
      await this.#rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "n8n-decanter", version: "0" },
      });
      await this.#rpc("notifications/initialized");
    })().catch((err) => {
      this.#initialized = undefined;
      throw err;
    });
    return this.#initialized;
  }

  async #accessToken(forceRefresh = false): Promise<string> {
    if (this.#auth.kind === "bearer") return this.#auth.token;
    if (this.#auth.kind === "upstream") throw new Error("internal: no MCP access token exists in upstream auth mode — use authHeaders()");
    const { data } = this.#auth;
    if (!forceRefresh && this.#cacheValid(data)) return data.accessToken!;
    // one refresh at a time in-process: concurrent callTool()s join the same
    // redemption instead of double-spending the single-use refresh token
    this.#refreshInFlight ??= this.#refresh().finally(() => {
      this.#refreshInFlight = undefined;
    });
    return this.#refreshInFlight;
  }

  async authHeaders(forceRefresh = false): Promise<Record<string, string>> {
    if (this.#auth.kind === "upstream") return {};
    return { authorization: `Bearer ${await this.#accessToken(forceRefresh)}` };
  }

  /**
   * Whether a 401 is worth one forced-refresh retry. Only OAuth can mint a new
   * token; a static bearer and upstream mode would send the identical request
   * again, for nothing — and n8n's MCP endpoint allows 100 requests per IP per
   * 5 minutes, so a pointless retry is not free.
   */
  get canRefresh(): boolean {
    return this.authKind === "oauth";
  }

  get authKind(): McpAuth["kind"] {
    return this.#auth.kind;
  }

  #cacheValid(data: McpAuthFile): boolean {
    return data.accessToken !== undefined && data.accessTokenExpiresAt !== undefined && new Date(data.accessTokenExpiresAt).getTime() > Date.now();
  }

  #reReadAuth(file: string): McpAuthFile | null {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as McpAuthFile;
    } catch {
      return null;
    }
  }

  /**
   * Redeem the (single-use, rotating) refresh token, coordinating with other
   * decanter processes sharing the auth file (watch + a manual push):
   *
   * - **Fast path:** another process already minted a *valid cached access
   *   token* on disk — reuse it, no redemption at all.
   * - Otherwise redeem OUR in-memory refresh token. We deliberately do NOT
   *   proactively adopt a *differing* on-disk refresh token here: after a
   *   failed persist (warned, non-fatal) our in-memory token is the newer,
   *   valid one and the on-disk token is the stale pre-rotation string —
   *   adopting it would redeem a spent token and strand a session that would
   *   otherwise keep working.
   * - Only an **`invalid_grant`** tells us our token is genuinely spent (a
   *   lost cross-process race): re-read once and, if disk now holds a newer
   *   token, retry with the winner's — else surface the re-init guidance.
   */
  async #refresh(): Promise<string> {
    const { data, file } = this.#auth as Extract<McpAuth, { kind: "oauth" }>;
    const onDisk = this.#reReadAuth(file);
    if (onDisk !== null && this.#cacheValid(onDisk) && onDisk.accessToken !== data.accessToken) {
      Object.assign(data, onDisk);
      return onDisk.accessToken!;
    }
    try {
      return await this.#redeemAndPersist(data, file);
    } catch (err) {
      if (!(err instanceof TokenRefreshError) || err.reason !== "invalid_grant") throw err;
      const latest = this.#reReadAuth(file);
      if (latest === null || latest.refreshToken === data.refreshToken) throw err;
      Object.assign(data, latest);
      if (this.#cacheValid(data)) return data.accessToken!;
      return this.#redeemAndPersist(data, file);
    }
  }

  async #redeemAndPersist(data: McpAuthFile, file: string): Promise<string> {
    const tokens = await refreshAccessToken(this.#host, data.clientId, data.refreshToken, this.#timeoutMs, { sleep: this.#sleep, log: this.#log });
    data.refreshToken = tokens.refreshToken;
    data.accessToken = tokens.accessToken;
    data.accessTokenExpiresAt = tokens.accessTokenExpiresAt;
    try {
      persistAuthFile(file, data);
    } catch (err) {
      this.#log?.warn(`could not persist the rotated MCP refresh token to ${file} (${(err as Error).message}) — the next run may need a fresh \`init\``);
    }
    return tokens.accessToken;
  }

  async #rpc(method: string, params?: unknown): Promise<unknown> {
    const body: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) body.params = params;
    const isNotification = method.startsWith("notifications/");
    if (!isNotification) body.id = ++this.#rpcId;

    const timeoutError = () =>
      new Error(`MCP ${method} timed out after ${this.#timeoutMs / 1000}s — n8n did not respond (raise "requestTimeoutMs" in decanter.config.json for a slow instance)`);
    let res: Response;
    let refreshed = false;
    let rateRetries = 0;
    let sessionRetried = false;
    for (;;) {
      const auth = await this.authHeaders(refreshed);
      try {
        res = await fetch(this.#host + MCP_PATH, {
          method: "POST",
          headers: {
            ...auth,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(this.#sessionId !== undefined && { "mcp-session-id": this.#sessionId }),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch (err) {
        const name = (err as Error).name;
        if (name === "TimeoutError" || name === "AbortError") throw timeoutError();
        throw err;
      }
      if (res.status === 401 && this.canRefresh && !refreshed) {
        refreshed = true;
        continue;
      }
      // n8n rate-limits the MCP endpoint (verified: 100 requests per IP per
      // 5 MINUTES on 2.30.7 — mcp.config.ts, N8N_MCP_SERVER_RATE_LIMIT) — a
      // rejected request was NOT applied, so retrying is safe for every
      // method, including update_workflow. The wait itself is
      // `rateLimitDelayMs`, shared with the OAuth endpoints so the two
      // backoffs cannot drift apart.
      if (res.status === 429 && rateRetries < RATE_LIMIT_RETRIES) {
        rateRetries++;
        const delayMs = rateLimitDelayMs(res, rateRetries);
        if (delayMs > 5000) this.#log?.warn(`n8n rate-limited the MCP endpoint (429) — waiting ${Math.round(delayMs / 1000)}s before retrying (n8n allows 100 requests / 5 min by default)`);
        await res.text().catch(() => {});
        await this.#sleep(delayMs);
        continue;
      }
      // 404 *with* a session id usually means the server dropped our MCP
      // session (restart/expiry), not a missing endpoint — re-handshake once
      if (res.status === 404 && this.#sessionId !== undefined && !sessionRetried && method === "tools/call") {
        sessionRetried = true;
        this.#sessionId = undefined;
        this.#initialized = undefined;
        await res.text().catch(() => {});
        await this.#ensureInitialized();
        continue;
      }
      break;
    }

    const sid = res.headers.get("mcp-session-id");
    if (sid !== null) this.#sessionId = sid;
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      // the AbortSignal also covers body consumption — map it to the same
      // friendly message instead of a bare TimeoutError
      const name = (err as Error).name;
      if (name === "TimeoutError" || name === "AbortError") throw timeoutError();
      throw err;
    }
    if (res.status === 401) {
      throw new Error(this.#auth.kind === "bearer"
        ? "the MCP token was rejected (401) — mint a fresh one in n8n (Settings → MCP) and update N8N_MCP_TOKEN (the public API key is not a valid MCP token)"
        : this.#auth.kind === "upstream"
          ? `MCP authorization rejected (401) — decanter sent no credential by design (${AUTH_MODE_ENV}=upstream); the upstream auth proxy in front of ${this.#host} did not attach a valid one`
          : "MCP authorization rejected (401) — re-run: n8n-decanter init");
    }
    // 403 is what a SWITCHED-OFF MCP server answers a valid token with, verified
    // on n8n 2.30.7 (Plan 74). It never 404s for that — 404 means the endpoint
    // is not there at all. Without this branch the user got a bare
    // "403 Forbidden" for a state they reach by flipping a documented switch.
    // Note a missing/stale token still 401s while MCP is off, so the 401 above
    // can mask this one; the troubleshooting page says so.
    if (res.status === 403) {
      const detail = ((): string => {
        try {
          const m = (JSON.parse(text) as { message?: unknown }).message;
          return typeof m === "string" && m !== "" ? ` (${m})` : "";
        } catch {
          return "";
        }
      })();
      throw new Error(`n8n refused the MCP request (403)${detail} — turn MCP access on in n8n (Settings → MCP); if it is on, the token's user may lack access`);
    }
    if (res.status === 404) {
      throw new Error(`no MCP endpoint at ${this.#host}${MCP_PATH} (404) — this n8n has no MCP server: check N8N_HOST points at the right instance, and that n8n is ≥ ~2.20 (a server that exists but is switched off answers 403, not 404)`);
    }
    if (isNotification) return undefined;
    if (!res.ok) throw new Error(`MCP ${method} failed: ${res.status} ${res.statusText}\n${text.slice(0, 2000)}`);

    let message: { id?: unknown; result?: unknown; error?: { message?: string } } | undefined;
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      for (const line of text.split("\n")) {
        if (!line.startsWith("data:")) continue;
        try {
          const parsed = JSON.parse(line.slice(5).trim()) as typeof message;
          if (parsed?.id === body.id) message = parsed;
        } catch {
        }
      }
    } else if (text !== "") {
      try {
        message = JSON.parse(text) as typeof message;
      } catch {
        throw new Error(`MCP ${method}: the server answered 200 with non-JSON content (${JSON.stringify(text.slice(0, 120))}) — is ${this.#host} really your n8n instance (captive portal, proxy)?`);
      }
    }
    if (message?.error) throw new Error(`MCP ${method} error: ${message.error.message ?? JSON.stringify(message.error)}`);
    if (message === undefined) throw new Error(`MCP ${method}: no response message in ${JSON.stringify(text.slice(0, 200))}`);
    return message.result;
  }
}

export function createMcpClient(config: { host: string; configDir: string; requestTimeoutMs: number; authMode?: AuthMode }, log?: Log): McpClient {
  if (config.host === "") {
    throw new Error(HOST_UNSET);
  }
  const auth = resolveMcpAuth(config.configDir, config.host, log, config.authMode);
  if (auth === null) {
    throw new Error(
      "no MCP credentials — run `n8n-decanter init . --token <mcp-token>` (n8n → Settings → MCP → API key),\n" +
        "  or bare `n8n-decanter init` to connect via OAuth in a browser, or set N8N_MCP_TOKEN",
    );
  }
  return new McpClient({ host: config.host, auth, requestTimeoutMs: config.requestTimeoutMs, log });
}

const SEARCH_LIMIT = 200;

export async function searchWorkflows(mcp: McpClient, log?: Log): Promise<McpWorkflowSummary[]> {
  const res = await mcp.callTool<{ data: McpWorkflowSummary[] }>("search_workflows", { limit: SEARCH_LIMIT });
  const rows = res.data ?? [];
  if (rows.length === SEARCH_LIMIT) {
    log?.warn(`the instance returned exactly ${SEARCH_LIMIT} workflows (the page cap) — the list is probably truncated; workflows beyond it are invisible to name resolution and the picker`);
  }
  return rows;
}

export async function getWorkflowDetails(mcp: McpClient, id: string): Promise<Workflow> {
  const res = await mcp.callTool<{ workflow: Workflow }>("get_workflow_details", { workflowId: id });
  for (const node of res.workflow.nodes ?? []) {
    if (node.type === CODE_NODE_TYPE && node.parameters && node.parameters.jsCode === undefined
        && (node.parameters.language === undefined || node.parameters.language === "javaScript")) {
      node.parameters.jsCode = "";
    }
  }
  return res.workflow;
}

export async function updateWorkflow(mcp: McpClient, id: string, operations: McpOperation[]): Promise<McpUpdateSummary> {
  return mcp.callTool<McpUpdateSummary>("update_workflow", { workflowId: id, operations });
}

export interface PinDataScaffold {
  nodeSchemasToGenerate: Record<string, unknown>;
  nodesWithoutSchema: string[];
  nodesSkipped: string[];
  coverage: {
    withSchemaFromExecution: number;
    withSchemaFromDefinition: number;
    withoutSchema: number;
    skipped: number;
    total: number;
  };
}

export async function prepareTestPinData(mcp: McpClient, id: string): Promise<PinDataScaffold> {
  return callToolByAnyName<PinDataScaffold>(mcp, MCP_TOOL.preparePinData, { workflowId: id });
}

export interface McpExecutionSummary {
  id: string;
  workflowId?: string;
  status?: string;
  mode?: string;
  startedAt?: string | null;
  stoppedAt?: string | null;
}

export async function searchExecutions(mcp: McpClient, { workflowId, status, limit }: { workflowId?: string; status?: string[]; limit?: number }): Promise<McpExecutionSummary[]> {
  const res = await callToolByAnyName<{ data?: McpExecutionSummary[]; error?: string }>(mcp, MCP_TOOL.searchExecutions, {
    ...(workflowId !== undefined && { workflowId }),
    ...(status !== undefined && { status }),
    ...(limit !== undefined && { limit }),
  });
  if (res.error !== undefined) throw new McpToolError(MCP_TOOL.searchExecutions[0], res.error);
  return res.data ?? [];
}

/**
 * Take the draft live. n8n reports failure in-band (`success: false` with the
 * reason, e.g. the not-available refusal) — normalized to a throw here.
 */
export async function publishWorkflowMcp(mcp: McpClient, id: string): Promise<{ activeVersionId?: string | null }> {
  const res = await mcp.callTool<{ success: boolean; activeVersionId?: string | null; error?: string }>("publish_workflow", { workflowId: id });
  if (res.success !== true) throw new McpToolError("publish_workflow", res.error ?? "publish failed");
  return res;
}

export async function unpublishWorkflowMcp(mcp: McpClient, id: string): Promise<void> {
  const res = await mcp.callTool<{ success: boolean; error?: string }>("unpublish_workflow", { workflowId: id });
  if (res.success !== true) throw new McpToolError("unpublish_workflow", res.error ?? "unpublish failed");
}

