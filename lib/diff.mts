import path from "node:path";
import { isManagedSource } from "./compile.mts";
import { getWorkflowDetails, type McpClient } from "./mcp.mts";
import { findWorkflowDir } from "./state.mts";
import { computeSyncFacts, type NodeSync } from "./status.mts";
import { style } from "./style.mts";
import type { Log } from "./types.mts";

interface Op {
  tag: " " | "-" | "+";
  line: string;
  aLine: number;
  bLine: number;
}

function toLines(s: string): string[] {
  if (s === "") return [];
  const lines = s.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function unifiedDiff(a: string, b: string, context = 2): string[] {
  const al = toLines(a);
  const bl = toLines(b);
  const n = al.length;
  const m = bl.length;
  if (n * m > 4_000_000) return ["(diff too large to render — contents differ)"];

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = al[i] === bl[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (al[i] === bl[j]) ops.push({ tag: " ", line: al[i], aLine: ++i, bLine: ++j });
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ tag: "-", line: al[i], aLine: ++i, bLine: j + 1 });
    else ops.push({ tag: "+", line: bl[j], aLine: i + 1, bLine: ++j });
  }
  while (i < n) ops.push({ tag: "-", line: al[i], aLine: ++i, bLine: j + 1 });
  while (j < m) ops.push({ tag: "+", line: bl[j], aLine: i + 1, bLine: ++j });

  const changed = ops.flatMap((op, idx) => (op.tag === " " ? [] : [idx]));
  if (changed.length === 0) return [];

  const hunks: Array<[number, number]> = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length - 1, changed[0] + context);
  for (const c of changed.slice(1)) {
    if (c - context <= end + 1) end = Math.min(ops.length - 1, c + context);
    else {
      hunks.push([start, end]);
      start = Math.max(0, c - context);
      end = Math.min(ops.length - 1, c + context);
    }
  }
  hunks.push([start, end]);

  const out: string[] = [];
  for (const [from, to] of hunks) {
    const slice = ops.slice(from, to + 1);
    const aCount = slice.filter((o) => o.tag !== "+").length;
    const bCount = slice.filter((o) => o.tag !== "-").length;
    out.push(`@@ -${slice[0].aLine},${aCount} +${slice[0].bLine},${bCount} @@`);
    for (const o of slice) out.push(o.tag + o.line);
  }
  return out;
}

function isDifferent(node: NodeSync): boolean {
  return node.state !== "in-sync";
}

function headline(node: NodeSync): { level: "info" | "warn" | "error"; text: string } {
  switch (node.state) {
    case "unknown-locally":
      return { level: "warn", text: "remote code node unknown locally — pull" };
    case "local-missing":
      return { level: "warn", text: `local file ${node.file} missing` };
    case "changed-remotely":
      return { level: "warn", text: "changed remotely — pull" };
    case "conflict":
      return { level: "error", text: "CONFLICT — changed both locally and remotely" };
    default:
      return { level: "info", text: `local changes in ${node.file} — push pending` };
  }
}

export async function diffWorkflow(mcp: McpClient, root: string, id: string, log: Log): Promise<void> {
  const remote = await getWorkflowDetails(mcp, id);
  const dir = findWorkflowDir(root, id, log);
  if (!dir) {
    log.warn(`${remote.name} (${id}): not pulled yet — n8n-decanter pull ${id}`);
    return;
  }
  log.info(`${remote.name} (${id})  [${path.relative(process.cwd(), dir)}]`);

  const facts = await computeSyncFacts(remote, dir);
  const changed = facts.nodes.filter(isDifferent);
  if (changed.length === 0 && facts.deleted.length === 0) {
    log.info(style.dim("  no differences — every tracked node matches the draft"));
    return;
  }

  for (const node of changed) {
    for (const w of node.warnings ?? []) log.warn(w);
    const { level, text } = headline(node);
    log[level](`  ${node.name}: ${text}`);
    if (node.remoteBody === undefined || node.localBody === undefined || node.localBody === null || node.file === undefined) continue;
    log.info(`    ${style.dim("--- remote (n8n)")}`);
    const bundled = isManagedSource(path.join(dir, node.file)) && node.file.endsWith(".js");
    log.info(`    ${style.dim(`+++ local (${node.file}${bundled ? ", bundled" : ""})`)}`);
    for (const line of unifiedDiff(node.remoteBody, node.localBody)) {
      const styled = line.startsWith("+") ? style.green(line) : line.startsWith("-") ? style.red(line) : style.dim(line);
      log.info(`    ${styled}`);
    }
  }

  for (const node of facts.deleted) {
    log.warn(`  ${node.file}: node ${node.id} deleted remotely`);
  }
}
