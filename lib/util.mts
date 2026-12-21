import { createHash } from "node:crypto";
import type { JsCodeNode, Workflow, WorkflowNode, WorkflowPut } from "./types.mts";

export const CODE_NODE_TYPE = "n8n-nodes-base.code";
export const FILE_PLACEHOLDER_PREFIX = "//@file:";
export const CODE_DIR = "code";
const MARKER_LINE_PREFIX = "// n8n-decanter · ";
const MARKER_SEP = " · ";
const DO_NOT_EDIT = "do not edit here";

export function isJsCodeNode(node: WorkflowNode | null | undefined): node is JsCodeNode {
  return (
    node?.type === CODE_NODE_TYPE &&
    typeof node.parameters?.jsCode === "string" &&
    (node.parameters.language === undefined || node.parameters.language === "javaScript")
  );
}

export function sha256(text: string): string {
  return "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
}

export type MarkerPosition = "leading" | "trailing";

export interface Provenance {
  sourcePath: string;
  cliVersion?: string | null;
  commit?: string | null;
  at?: string | null;
}

export interface SplitMarker {
  body: string;
  marker: string | null;
  markerHash: string | null;
  where: MarkerPosition | null;
  sourcePath: string | null;
}

export function splitMarker(code: string): SplitMarker {
  if (code.startsWith(MARKER_LINE_PREFIX)) {
    const nl = code.indexOf("\n");
    const line = nl === -1 ? code : code.slice(0, nl);
    const hash = line.match(/(?:^|\s)@ts-n8n (sha256:[0-9a-f]{64})(?:\s|$)/);
    if (hash) {
      const fields = line.slice(MARKER_LINE_PREFIX.length).split(MARKER_SEP);
      return {
        body: nl === -1 ? "" : code.slice(nl + 1),
        marker: line,
        markerHash: hash[1],
        where: "leading",
        sourcePath: fields.length > 1 ? fields[0] : null,
      };
    }
  }
  const m = code.match(/(?:^|\n)(\/\/ @ts-n8n (sha256:[0-9a-f]{64}))[ \t]*\n?[ \t\n]*$/);
  if (!m) return { body: code, marker: null, markerHash: null, where: null, sourcePath: null };
  const start = m.index! + (m[0].startsWith("\n") ? 1 : 0);
  return { body: code.slice(0, start), marker: m[1], markerHash: m[2], where: "trailing", sourcePath: null };
}

export function markerExtension(split: SplitMarker): ".js" | ".ts" | null {
  if (split.markerHash === null) return null;
  if (split.where === "trailing") return ".ts";
  return split.sourcePath?.endsWith(".js") ? ".js" : ".ts";
}

export function renderMarkerLine(prov: Provenance, hash: string): string {
  const stamp = [prov.cliVersion ? "v" + prov.cliVersion : null, prov.commit, prov.at].filter((f) => f).join(" ");
  const fields = [prov.sourcePath, DO_NOT_EDIT, `@ts-n8n ${hash}`];
  if (stamp !== "") fields.push(stamp);
  return MARKER_LINE_PREFIX + fields.join(MARKER_SEP);
}

export function withMarker(compiledJs: string, prov: Provenance): { jsCode: string; hash: string } {
  const body = compiledJs.endsWith("\n") ? compiledJs : compiledJs + "\n";
  const hash = sha256(body);
  return { jsCode: renderMarkerLine(prov, hash) + "\n" + body, hash };
}

export function placeholderFile(node: JsCodeNode): string | null {
  const jsCode = node.parameters.jsCode;
  if (!jsCode.startsWith(FILE_PLACEHOLDER_PREFIX)) return null;
  return jsCode.slice(FILE_PLACEHOLDER_PREFIX.length).trim();
}

/**
 * Walk every `{ node: … }` target in a connections object (the four-level
 * source → type → group → target nesting), calling `cb` for each target
 * object. Non-object levels are skipped defensively.
 */
export function forEachConnectionTarget(
  connections: Record<string, unknown>,
  cb: (target: { node?: unknown }, source: string, type: string, outputIndex: number) => void,
): void {
  for (const [source, byType] of Object.entries(connections)) {
    if (!byType || typeof byType !== "object") continue;
    for (const [type, groups] of Object.entries(byType as Record<string, unknown>)) {
      if (!Array.isArray(groups)) continue;
      // The group index IS the source node's output index — an IF's group 0 is
      // its "true" branch, group 1 its "false" branch. It was in scope here all
      // along and never passed on, so every caller silently read output 0
      // (Plan 63 task 4).
      for (const [outputIndex, group] of groups.entries()) {
        if (!Array.isArray(group)) continue;
        for (const target of group) {
          if (target && typeof target === "object") cb(target as { node?: unknown }, source, type, outputIndex);
        }
      }
    }
  }
}

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[/\\:*?"<>|]/g, "-")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control chars from filenames is intentional.
    .replace(/[\x00-\x1f]/g, "")
    .trim()
    .replace(/\.+$/, "");
  return cleaned || "unnamed";
}

export interface NodeRef {
  name: string;
  ref: string;
}

/**
 * The four reference forms n8n itself recognises — its `applyAccessPatterns`
 * rewrites exactly these on a rename (Plan 64). If n8n treats it as a reference,
 * our guard has to know it, or a rename strands something nothing reports.
 *
 * A quoted-string body: any escape, or any char that isn't the quote/backslash.
 */
const QUOTED = String.raw`(['"\`])((?:\\.|(?!\1)[^\\\n])*)\1`;
const NODE_REF_PATTERNS = [
  new RegExp(String.raw`\$\(\s*${QUOTED}\s*\)`, "g"),
  new RegExp(String.raw`\$node\[\s*${QUOTED}\s*\]`, "g"),
  new RegExp(String.raw`\$items\(\s*${QUOTED}\s*[,)]`, "g"),
] as const;
const NODE_DOT_RE = /\$node\.([A-Za-z_$][\w$]*)/g;

const unescapeRef = (raw: string) => raw.replace(/\\(.)/g, "$1");

export function findNodeRefs(source: string): NodeRef[] {
  const byRef = new Map<string, NodeRef>();
  const add = (name: string, ref: string): void => {
    if (name.includes("${") || byRef.has(ref)) return;
    byRef.set(ref, { name, ref });
  };
  for (const re of NODE_REF_PATTERNS) {
    for (const m of source.matchAll(re)) add(unescapeRef(m[2]), m[0].replace(/,$/, ")"));
  }
  for (const m of source.matchAll(NODE_DOT_RE)) add(m[1], m[0]);
  return [...byRef.values()];
}

const BRANCH_READ_PATTERNS = [
  new RegExp(String.raw`\$\(\s*${QUOTED}\s*\)\s*\.\s*all\(\s*([1-9]\d*)\s*\)`, "g"),
  new RegExp(String.raw`\$items\(\s*${QUOTED}\s*,\s*([1-9]\d*)\s*[,)]`, "g"),
] as const;

export interface BranchRead extends NodeRef {
  output: number;
}

export function findBranchReads(source: string): BranchRead[] {
  const byRef = new Map<string, BranchRead>();
  for (const re of BRANCH_READ_PATTERNS) {
    for (const m of source.matchAll(re)) {
      const ref = m[0].replace(/,$/, ")");
      const name = unescapeRef(m[2]);
      if (name.includes("${") || byRef.has(ref)) continue;
      byRef.set(ref, { name, ref, output: Number(m[3]) });
    }
  }
  return [...byRef.values()];
}

export function kebabCase(name: string): string {
  const kebab = sanitizeFilename(name)
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1-$2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1-$2")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return kebab || "unnamed";
}

const TOP_LEVEL_ORDER = [
  "id", "name", "active", "isArchived", "createdAt", "updatedAt",
  "nodes", "connections", "settings", "staticData", "meta", "pinData",
  "tags", "versionId",
];
const NODE_ORDER = [
  "id", "name", "type", "typeVersion", "position", "disabled",
  "parameters", "credentials",
];

function sortKeys(obj: object, preferred: string[] = []): string[] {
  const keys = Object.keys(obj);
  keys.sort((a, b) => {
    const ia = preferred.indexOf(a);
    const ib = preferred.indexOf(b);
    if (ia !== -1 || ib !== -1) {
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return keys;
}

function orderDeep(value: unknown, preferred: string[] = []): unknown {
  if (Array.isArray(value)) return value.map((v) => orderDeep(v));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of sortKeys(value, preferred)) out[k] = orderDeep((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(orderDeep(value));
}

export function stableWorkflowJson(wf: Workflow): string {
  const ordered: Record<string, unknown> = {};
  for (const k of sortKeys(wf, TOP_LEVEL_ORDER)) {
    ordered[k] = k === "nodes"
      ? wf.nodes.map((n) => orderDeep(n, NODE_ORDER))
      : orderDeep(wf[k]);
  }
  return JSON.stringify(ordered, null, 2) + "\n";
}

const SETTINGS_WHITELIST = [
  "saveExecutionProgress", "saveManualExecutions", "saveDataErrorExecution",
  "saveDataSuccessExecution", "executionTimeout", "timezone", "errorWorkflow",
];

export function sanitizeForPut(wf: Workflow): WorkflowPut {
  const settings: Record<string, unknown> = {};
  for (const k of SETTINGS_WHITELIST) {
    if (wf.settings && wf.settings[k] !== undefined) settings[k] = wf.settings[k];
  }
  const out: WorkflowPut = {
    name: wf.name,
    nodes: wf.nodes,
    connections: wf.connections,
    settings,
  };
  if (wf.staticData !== undefined && wf.staticData !== null) out.staticData = wf.staticData;
  return out;
}

export function publicationState(wf: Workflow | undefined): "published" | "unpublished" | undefined {
  if (typeof wf?.active !== "boolean") return undefined;
  return wf.active ? "published" : "unpublished";
}

export function publishedVersionLagsDraft(wf: Workflow | undefined): boolean | undefined {
  if (publicationState(wf) !== "published") return undefined;
  if (typeof wf?.versionId !== "string" || typeof wf?.activeVersionId !== "string") return undefined;
  return wf.activeVersionId !== wf.versionId;
}

export function workflowStructureHash(wf: Workflow): string {
  const clone = structuredClone(sanitizeForPut(wf));
  for (const node of clone.nodes ?? []) {
    if (isJsCodeNode(node)) node.parameters.jsCode = "";
  }
  return sha256(JSON.stringify(orderDeep(clone)));
}
