import { AUTH_MODE_ENV } from "./config.mts";
import type { AuthMode, DataTable, DataTableColumn, DataTableRow, Execution, Workflow } from "./types.mts";

/**
 * Which n8n API scope a refused request needed (Plan 63 task 6).
 *
 * A 403 says "valid key, missing scope" and n8n names no scope — so the caller
 * is left guessing which of eight to add. The scope names are already pinned in
 * `template/.env.example` and the smoke suite, and Plan 25 verified the trap
 * this exists for: column and row reads have **distinct** scopes that do not
 * fold into `dataTable:read`, so a key that lists tables fine still 403s on
 * `/columns`.
 */
function scopeHint(method: string, pathname: string, authMode: AuthMode): string {
  const scope = scopeName(method, pathname);
  if (authMode === "upstream") {
    const where = "The key belongs to the upstream auth proxy, not to your .env — fix it where the proxy mints it.";
    return scope === "" ? where : `${scope} ${where}`;
  }
  return scope === "" ? "Check the key's scopes in n8n → Settings → n8n API." : scope;
}

function notFoundHint(method: string, pathname: string): string {
  if (method === "GET" && /^\/api\/v1\/executions\/[^/?]+(\?.*)?$/.test(pathname)) {
    return ". That execution does not exist on this instance — check the id; n8n's execution data-retention pruning may have removed it.";
  }
  if (method === "GET" && /^\/api\/v1\/workflows\/[^/?]+(\?.*)?$/.test(pathname)) {
    return ". That workflow does not exist on this instance — deleted since the last pull, or the API key's project cannot see it.";
  }
  return "";
}

function scopeName(method: string, pathname: string): string {
  const readOnly = " decanter only ever READS data tables — no write scope is needed.";
  if (pathname.includes("/data-tables/") && pathname.includes("/columns")) return `Add \`dataTableColumn:read\` (listing tables uses \`dataTable:list\`, which does NOT cover columns).${readOnly}`;
  if (pathname.includes("/data-tables/") && pathname.includes("/rows")) return `Add \`dataTableRow:read\` (separate from \`dataTable:read\`).${readOnly}`;
  if (pathname.startsWith("/api/v1/data-tables")) return `Add \`dataTable:list\` and \`dataTable:read\`.${readOnly}`;
  if (/^\/api\/v1\/executions\/\d/.test(pathname)) return "Add `execution:read`.";
  if (pathname.startsWith("/api/v1/executions")) return "Add `execution:list` (and `execution:read` to fetch one).";
  if (pathname.startsWith("/api/v1/workflows") && method === "POST") return "Add `workflow:create` (`backup restore` redeploys a backup as a new workflow).";
  if (pathname.startsWith("/api/v1/workflows")) return "Add `workflow:read` (and `workflow:list` for init's connection check).";
  return "";
}

export class N8nApi {
  #host: string;
  #apiKey: string;
  #timeoutMs: number;
  #authMode: AuthMode;

  constructor({ host, apiKey, requestTimeoutMs = 30_000, authMode = "credentials" }: { host: string; apiKey: string; requestTimeoutMs?: number; authMode?: AuthMode }) {
    this.#host = host;
    this.#apiKey = apiKey;
    this.#timeoutMs = requestTimeoutMs;
    this.#authMode = authMode;
  }

  async listExecutions({ workflowId, status, limit = 5, includeData = true }: { workflowId?: string; status?: string; limit?: number; includeData?: boolean }): Promise<Execution[]> {
    const query = new URLSearchParams({
      includeData: includeData ? "true" : "false",
      limit: String(limit),
      ...(workflowId !== undefined && { workflowId }),
      ...(status !== undefined && { status }),
    });
    const page = (await this.#request("GET", `/api/v1/executions?${query}`)) as { data: Execution[] };
    return page.data;
  }

  async getExecution(id: string): Promise<Execution> {
    return this.#request("GET", `/api/v1/executions/${encodeURIComponent(id)}?includeData=true`) as Promise<Execution>;
  }

  async getWorkflow(id: string): Promise<Workflow> {
    return this.#request("GET", `/api/v1/workflows/${encodeURIComponent(id)}`) as Promise<Workflow>;
  }

  async createWorkflow(workflow: unknown): Promise<Workflow> {
    return this.#request("POST", "/api/v1/workflows", workflow) as Promise<Workflow>;
  }

  async listDataTables(): Promise<DataTable[]> {
    const all: DataTable[] = [];
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({ limit: "100", ...(cursor !== undefined && { cursor }) });
      const page = (await this.#request("GET", `/api/v1/data-tables?${query}`)) as { data: DataTable[]; nextCursor?: string | null };
      all.push(...page.data);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return all;
  }

  /**
   * A data table's columns (its schema). Tolerates both a bare array and a
   * `{ data: [...] }` envelope so a shape difference between n8n versions
   * doesn't break the fetch. Read-only.
   */
  async getDataTableColumns(id: string): Promise<DataTableColumn[]> {
    const res = (await this.#request("GET", `/api/v1/data-tables/${encodeURIComponent(id)}/columns`)) as DataTableColumn[] | { data: DataTableColumn[] };
    return Array.isArray(res) ? res : res.data;
  }

  async getDataTableRows(
    id: string,
    { limit = 100, cursor, filter, search, sortBy }: { limit?: number; cursor?: string; filter?: string; search?: string; sortBy?: string } = {},
  ): Promise<{ data: DataTableRow[]; nextCursor?: string | null }> {
    const query = new URLSearchParams({
      limit: String(limit),
      ...(cursor !== undefined && { cursor }),
      ...(filter !== undefined && { filter }),
      ...(search !== undefined && { search }),
      ...(sortBy !== undefined && { sortBy }),
    });
    return (await this.#request("GET", `/api/v1/data-tables/${encodeURIComponent(id)}/rows?${query}`)) as { data: DataTableRow[]; nextCursor?: string | null };
  }

  async #request(method: string, pathname: string, body?: unknown): Promise<unknown> {
    try {
      // The signal also covers body consumption, so a stalled response
      // stream can't hang the CLI either.
      const res = await fetch(this.#host + pathname, {
        method,
        headers: {
          // OMITTED, not blanked, in upstream mode: the proxy in front of n8n
          // APPENDS its key to whatever the client sent, and n8n answers 401 to
          // the pair (measured 2026-09-09). An empty header is still a header.
          ...(this.#authMode === "credentials" && { "X-N8N-API-KEY": this.#apiKey }),
          accept: "application/json",
          ...(body !== undefined && { "content-type": "application/json" }),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 401) {
          throw new Error(this.#authMode === "upstream"
            ? `${method} ${pathname} was rejected (401) — decanter sent no API key by design (${AUTH_MODE_ENV}=upstream); the upstream auth proxy did not attach a valid one`
            : `${method} ${pathname} was rejected (401) — N8N_API_KEY is not valid for ${this.#host} (n8n → Settings → n8n API)`);
        }
        if (res.status === 403) {
          throw new Error(this.#authMode === "upstream"
            ? `${method} ${pathname} was refused (403) — the API key the upstream auth proxy attaches is valid but lacks a scope. ${scopeHint(method, pathname, this.#authMode)}`
            : `${method} ${pathname} was refused (403) — N8N_API_KEY is valid but lacks a scope. ${scopeHint(method, pathname, this.#authMode)}`);
        }
        throw new Error(`${method} ${pathname} failed: ${res.status} ${res.statusText}${res.status === 404 ? notFoundHint(method, pathname) : ""}\n${text.slice(0, 2000)}`);
      }
      return text ? JSON.parse(text) : undefined;
    } catch (err) {
      const name = (err as Error).name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new Error(`${method} ${pathname} timed out after ${this.#timeoutMs / 1000}s — n8n did not respond (raise "requestTimeoutMs" in decanter.config.json for a slow instance)`);
      }
      throw err;
    }
  }
}
