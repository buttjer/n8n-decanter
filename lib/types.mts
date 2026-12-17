export type NodeParameters = Record<string, unknown> & {
  jsCode?: string;
  language?: string;
  mode?: string;
};

export interface WorkflowNode {
  id: string;
  name: string;
  type: string;
  parameters: NodeParameters;
  [key: string]: unknown;
}

export interface JsCodeNode extends WorkflowNode {
  type: "n8n-nodes-base.code";
  parameters: NodeParameters & { jsCode: string };
}

export interface Workflow {
  id: string;
  name: string;
  active?: boolean;
  versionId?: string;
  activeVersionId?: string | null;
  nodes: WorkflowNode[];
  connections: Record<string, unknown>;
  settings?: Record<string, unknown>;
  staticData?: unknown;
  [key: string]: unknown;
}

export interface Execution {
  id: number | string;
  status?: string;
  workflowId?: string;
  workflowVersionId?: string;
  [key: string]: unknown;
}

export interface DataTable {
  id: string | number;
  name: string;
  projectId?: string;
  columns?: DataTableColumn[];
  [key: string]: unknown;
}

export interface DataTableColumn {
  id?: string | number;
  name: string;
  type?: string;
  [key: string]: unknown;
}

export type DataTableRow = Record<string, unknown>;

export interface WorkflowPut {
  name: string;
  nodes: WorkflowNode[];
  connections: Record<string, unknown>;
  settings: Record<string, unknown>;
  staticData?: unknown;
}

export interface NodeState {
  file: string;
  lastPushedHash?: string;
  name?: string;
}

export interface DecanterState {
  workflowId: string;
  name?: string;
  nodes: Record<string, NodeState>;
}

export interface DecanterConfig {
  configDir: string;
  root: string;
  workflows: string[];
  commitOnPush: boolean;
  commitOnPull: boolean;
  /** Per-request timeout for n8n API calls, milliseconds (default 30 000). */
  requestTimeoutMs: number;
  /**
   * Whether the read-only `data-tables` fetch is available (default `true`).
   * `false` refuses the fetch with a clear message and the recommended key
   * needn't carry the data-table read scopes; `data-tables clean` (offline)
   * stays available regardless.
   */
  dataTables: boolean;
  /**
   * n8n version the local `--simulate` engine runs (npx tag / Docker tag). Optional —
   * absent, simulate defaults to the smoke pin (DEFAULT_N8N_VERSION) and hints
   * to pin it to match your instance. "Engine-true" means true to *your* n8n,
   * so pinning this to the running version is recommended (Plan 7).
   */
  n8nVersion?: string;
  /**
   * Keep the read-only `workflow.json` snapshot auto-fresh after an agent
   * restructures a workflow through the guard (`mcp connect`/`serve`, Plan 51
   * Part A). Default `true`; `false` disables the background refresh (CI /
   * deterministic setups). The refresh is fire-and-forget, git-gated, and
   * tracked-only — see lib/mirror.mts.
   */
  liveMirror: boolean;
  /**
   * Cap on the retained `backups/` working set per workflow (Plan 51 Part B).
   * Default `20`; `0` keeps all. Each `backup create` appends one file and
   * rolling-prunes the oldest beyond this count.
   */
  backupLimit: number;
  host: string;
  apiKey: string;
  /**
   * Who attaches the n8n credentials (Plan 92). `"credentials"` is decanter
   * itself, from `apiKey` / `N8N_MCP_TOKEN` / `.decanter-auth.json`.
   * `"upstream"` says a proxy in front of n8n does it, so decanter must send
   * **no credential header at all** — measured 2026-09-09 against agentgateway:
   * a client-sent `X-N8N-API-KEY` is APPENDED to the one the proxy adds, and
   * n8n answers 401 to the pair. A placeholder value cannot fix that; only
   * omitting the header can.
   */
  authMode: AuthMode;
}

export type AuthMode = "credentials" | "upstream";

export interface Log {
  info(message: string): void;
  ok(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
