import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { EXECUTIONS_DIR } from "./executions.mts";
import { callToolByAnyName, getWorkflowDetails, MCP_TOOL, type McpClient, updateWorkflow } from "./mcp.mts";
import { createPrompt } from "./prompt.mts";
import { buildNodeCode, pushWorkflow } from "./push.mts";
import { readState, writeState } from "./state.mts";
import { diffItems, firstRunItems, isLoopDriver, isPureNode, type NodeDiff, populatedOutputs, type Provenance, type RunData, type RunItem, readCapture, scenarioIsSynthetic, scenarioProvenance, type SimSource } from "./simulate.mts";
import type { DecanterConfig, Log, Workflow } from "./types.mts";
import { isJsCodeNode, publicationState, sha256, splitMarker } from "./util.mts";
import { type DanglingRef, danglingNodeRefs, describeDanglingRefs } from "./validate.mts";

const SNAPSHOT_FILE = `${EXECUTIONS_DIR}/.test-snapshot.json`;

interface DraftSnapshot {
  versionId?: string;
  jsCode: Record<string, string>;
}

export interface NodeCoverage {
  total: number;
  emitted: number;
  empty: string[];
}

export interface TestReport {
  source: string;
  executionId: string | null;
  status: string;
  error?: string;
  pinned: string[];
  syntheticPins: boolean;
  provenance: Record<string, Provenance>;
  diffs: NodeDiff[];
  divergent: string[];
  coverage?: NodeCoverage;
  tested: "local (pushed to the draft)" | "draft as-is";
  localDiffersFromTested: boolean;
  restored?: boolean;
  firstIterationOnly?: boolean;
  ok: boolean;
}

export function buildTestPins(wf: Workflow, runData: RunData, ref: string, source: SimSource): { pinData: Record<string, RunItem[]>; pinned: string[] } {
  const pinData: Record<string, RunItem[]> = {};
  const gaps: string[] = [];
  for (const node of wf.nodes) {
    if (node.disabled === true || isPureNode(node) || isLoopDriver(node)) continue;
    const items = firstRunItems(runData[node.name]);
    if (items === undefined) {
      gaps.push(node.name);
      continue;
    }
    pinData[node.name] = items;
  }
  if (gaps.length > 0) {
    const fix = source === "scenario"
      ? `n8n-decanter scenario create <workflow> "${ref}" --extend`
      : `n8n-decanter scenario create <workflow> --execution ${ref}`;
    throw new Error(
      `cannot pin ${gaps.map((g) => `"${g}"`).join(", ")} — no captured output in ${source} ${ref}, and an unpinned ` +
        `trigger/network node would run for REAL on the instance. \`test\` pins EVERY non-pure node, which is stricter than ` +
        `\`preflight --simulate\` (it only demands the ones the capture reached). Add them with: ${fix}`,
    );
  }
  return { pinData, pinned: Object.keys(pinData) };
}

export function coverageOf(wf: Workflow, pinned: Set<string>, ranData: RunData): NodeCoverage {
  const empty: string[] = [];
  let total = 0;
  let emitted = 0;
  for (const node of wf.nodes) {
    if (node.disabled === true || pinned.has(node.name)) continue;
    total++;
    if (populatedOutputs(ranData[node.name]).length > 0) emitted++;
    else empty.push(node.name);
  }
  return { total, emitted, empty };
}

function provedNothing(coverage: NodeCoverage | undefined): boolean {
  return coverage !== undefined && coverage.total > 0 && coverage.emitted === 0;
}

async function localDiffersFromDraft(dir: string, remote: Workflow, log: Log): Promise<boolean> {
  const state = readState(dir);
  if (!state) return false;
  const byId = new Map(remote.nodes.map((n) => [n.id, n]));
  for (const [nodeId, ns] of Object.entries(state.nodes)) {
    const node = byId.get(nodeId);
    if (!node || !isJsCodeNode(node)) continue;
    if (!existsSync(path.join(dir, ns.file))) continue;
    const { hash } = await buildNodeCode(dir, ns.file, log, { quietImportWarnings: true });
    if (hash !== sha256(splitMarker(node.parameters.jsCode).body)) return true;
  }
  return false;
}

function draftWording(wf: Workflow): string {
  if (publicationState(wf) === "published" && wf.versionId === wf.activeVersionId) return "the live workflow";
  return "the current n8n draft";
}

function snapshotOf(remote: Workflow): DraftSnapshot {
  const jsCode: Record<string, string> = {};
  for (const node of remote.nodes) {
    if (isJsCodeNode(node)) jsCode[node.name] = node.parameters.jsCode;
  }
  return { versionId: typeof remote.versionId === "string" ? remote.versionId : undefined, jsCode };
}

/**
 * Restore the pre-test draft: `restore_workflow_version` when the instance
 * has it (n8n ≥ 2.29 — re-applies the version as the draft, live untouched),
 * else fall back to writing the snapshot's jsCode back — but only onto a
 * draft that still matches what OUR push produced (re-checked here; a
 * concurrent edit wins and aborts the fallback). Either way the local state
 * re-baselines to the restored remote, so `diff` (and preflight's `parity`
 * check) read "local changes
 * pending push", not a conflict.
 */
async function restoreDraft(mcp: McpClient, dir: string, id: string, snapshot: DraftSnapshot, pushedHashes: Map<string, string>, log: Log): Promise<boolean> {
  let restored = false;
  if (snapshot.versionId !== undefined) {
    try {
      await mcp.callTool("restore_workflow_version", { workflowId: id, versionId: snapshot.versionId });
      log.ok(`restored the pre-test draft (version ${snapshot.versionId}) — the test push is undone (kept in n8n's version history)`);
      restored = true;
    } catch (err) {
      log.warn(`restore_workflow_version unavailable or failed (${(err as Error).message.split("\n")[0]}) — falling back to writing the snapshot back`);
    }
  }
  if (!restored) {
    const current = await getWorkflowDetails(mcp, id);
    const ops: Array<{ type: "updateNodeParameters"; nodeName: string; parameters: Record<string, unknown> }> = [];
    for (const node of current.nodes) {
      if (!isJsCodeNode(node)) continue;
      const wanted = snapshot.jsCode[node.name];
      if (wanted === undefined || node.parameters.jsCode === wanted) continue;
      const pushedHash = pushedHashes.get(node.name);
      if (pushedHash !== undefined && sha256(splitMarker(node.parameters.jsCode).body) !== pushedHash) {
        log.warn(`node "${node.name}": the draft changed again after the test push (a concurrent edit?) — NOT reverting it`);
        continue;
      }
      ops.push({ type: "updateNodeParameters", nodeName: node.name, parameters: { jsCode: wanted } });
    }
    if (ops.length > 0) await updateWorkflow(mcp, id, ops);
    log.ok(`wrote the pre-test code back to the draft (${ops.length} node${ops.length === 1 ? "" : "s"})`);
    restored = true;
  }
  const confirmed = await getWorkflowDetails(mcp, id);
  const state = readState(dir);
  if (state) {
    for (const node of confirmed.nodes) {
      if (!isJsCodeNode(node)) continue;
      const ns = state.nodes[node.id];
      if (ns) ns.lastPushedHash = sha256(splitMarker(node.parameters.jsCode).body);
    }
    writeState(dir, state);
  }
  return restored;
}

export interface StaticReport {
  id: string;
  name: string;
  dangling: DanglingRef[];
  ok: boolean;
}

export async function runStaticTest(mcp: McpClient, id: string, log: Log): Promise<StaticReport> {
  const remote = await getWorkflowDetails(mcp, id);
  const dangling = danglingNodeRefs(remote.nodes);
  const report: StaticReport = { id, name: remote.name, dangling, ok: dangling.length === 0 };
  if (report.ok) {
    log.ok(`"${remote.name}" (${id}) — draft is statically clean; nothing was executed`);
    log.info(`pass --scenario <slug> or --execution <id> to actually run it on the instance`);
  } else {
    log.error(`"${remote.name}" (${id}) — ${dangling.length} dangling $('…') reference(s) on the DRAFT:`);
    for (const line of describeDanglingRefs(dangling)) log.error(line);
  }
  return report;
}

export async function runTest(
  mcp: McpClient,
  config: DecanterConfig,
  dir: string,
  id: string,
  { ref, source, trigger }: { ref: string; source: SimSource; trigger?: string },
  log: Log,
): Promise<TestReport> {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const { exec, runData } = readCapture(dir, ref, source);
  const provenance = scenarioProvenance(exec);
  const syntheticPins = source === "scenario" && scenarioIsSynthetic(exec);

  let remote = await getWorkflowDetails(mcp, id);
  const dangling = danglingNodeRefs(remote.nodes);
  if (dangling.length > 0) {
    throw new Error(
      [`"${remote.name}" has ${dangling.length} dangling $('…') reference(s) on the draft — refusing to run it on the instance:`, ...describeDanglingRefs(dangling)].join("\n"),
    );
  }
  const snapshot = snapshotOf(remote);
  const differs = await localDiffersFromDraft(dir, remote, log);

  const { pinData, pinned } = buildTestPins(remote, runData, ref, source);
  const hasLoop = remote.nodes.some((n) => n.disabled !== true && isLoopDriver(n));

  let pushed = false;
  const pushedHashes = new Map<string, string>();
  if (differs && interactive) {
    let pushLocal = true;
    if (publicationState(remote) === "published") {
      const rl = createPrompt();
      try {
        const answer = (await rl.question(`local code differs from the draft. Test your LOCAL code (pushes it to the draft first), or ${draftWording(remote)} as-is? [local/draft] `)).trim().toLowerCase();
        pushLocal = answer === "" || answer.startsWith("l");
      } finally {
        rl.close();
      }
    }
    if (pushLocal) {
      const snapFile = path.join(dir, SNAPSHOT_FILE);
      mkdirSync(path.dirname(snapFile), { recursive: true });
      writeFileSync(path.join(dir, EXECUTIONS_DIR, ".gitignore"), "*\n");
      writeFileSync(snapFile, JSON.stringify(snapshot, null, 2) + "\n");
      await pushWorkflow(mcp, config.root, id, { commitOnPush: config.commitOnPush }, log);
      pushed = true;
      remote = await getWorkflowDetails(mcp, id);
      for (const node of remote.nodes) {
        if (isJsCodeNode(node)) pushedHashes.set(node.name, sha256(splitMarker(node.parameters.jsCode).body));
      }
    }
  }

  log.info(`testing ${pushed ? "your local code (pushed to the draft)" : draftWording(remote)} on the instance — ${pinned.length} node(s) pinned from ${source} ${ref}`);
  const result = await mcp.callTool<{ executionId: string | null; status: string; error?: string }>("test_workflow", {
    workflowId: id,
    pinData,
    ...(trigger !== undefined && { triggerNodeName: trigger }),
  });

  const diffs: NodeDiff[] = [];
  let coverage: NodeCoverage | undefined;
  if (result.executionId !== null && result.status === "success") {
    const execution = await callToolByAnyName<{ execution: unknown; data?: { resultData?: { runData?: RunData } }; error?: string }>(mcp, MCP_TOOL.getExecution, {
      workflowId: id,
      executionId: result.executionId,
      includeData: true,
    });
    const ranData = execution.data?.resultData?.runData ?? {};
    coverage = coverageOf(remote, new Set(pinned), ranData);
    for (const node of remote.nodes) {
      if (node.disabled === true || !isPureNode(node)) continue;
      if ((provenance.get(node.name) ?? "capture") !== "capture") continue;
      const expected = firstRunItems(runData[node.name]);
      if (expected === undefined) continue;
      const actual = firstRunItems(ranData[node.name]) ?? [];
      diffs.push({ node: node.name, equal: diffItems(expected, actual), expected: expected.map((i) => i.json), actual: actual.map((i) => i.json) });
    }
  }
  const divergent = diffs.filter((d) => !d.equal).map((d) => d.node);

  let restored: boolean | undefined;
  if (pushed) {
    const rl = createPrompt();
    let keep = true;
    try {
      keep = !(await rl.question("keep the pushed draft, or restore the pre-test draft? [keep/restore] ")).trim().toLowerCase().startsWith("r");
    } finally {
      rl.close();
    }
    if (!keep) restored = await restoreDraft(mcp, dir, id, snapshot, pushedHashes, log);
    else log.info(`kept — the draft now carries your local code (run "publish" to take it live)`);
    rmSync(path.join(dir, SNAPSHOT_FILE), { force: true });
  }

  return {
    source: `${source} ${ref}`,
    executionId: result.executionId,
    status: result.status,
    error: result.error,
    pinned,
    syntheticPins,
    provenance: Object.fromEntries(provenance),
    diffs,
    divergent,
    coverage,
    tested: pushed ? "local (pushed to the draft)" : "draft as-is",
    localDiffersFromTested: differs && !pushed,
    restored,
    firstIterationOnly: hasLoop,
    ok: result.status === "success" && (syntheticPins || divergent.length === 0) && !provedNothing(coverage),
  };
}

function printCoverage(coverage: NodeCoverage | undefined, log: Log): void {
  if (coverage === undefined || coverage.total === 0) return;
  const line = `coverage: ${coverage.emitted}/${coverage.total} unpinned node(s) emitted items`;
  if (coverage.empty.length === 0) log.ok(line);
  else log.warn(`${line} — ${coverage.empty.length} emitted none: ${coverage.empty.join(", ")}`);
}

export function printTestReport(r: TestReport, log: Log): void {
  if (r.status !== "success") {
    log.error(`instance test run failed: ${r.error ?? r.status}${r.executionId !== null ? ` (execution ${r.executionId})` : ""}`);
  } else {
    log.info(`instance run ${r.executionId} — ${r.diffs.length} node(s) diffed, ${r.pinned.length} pinned`);
    for (const d of r.diffs) {
      if (d.equal) log.ok(`${d.node}: matches capture`);
      else {
        log.error(`${d.node}: diverged from capture`);
        log.info(`    expected ${JSON.stringify(d.expected)}`);
        log.info(`    actual   ${JSON.stringify(d.actual)}`);
      }
    }
    printCoverage(r.coverage, log);
    if (provedNothing(r.coverage)) {
      log.error(
        `the run executed ${r.coverage?.total} unpinned node(s) and NOT ONE emitted an item — n8n reports that as "success", but no data moved, so nothing about this workflow was demonstrated. ` +
          `The usual cause is a pin that feeds a branch nothing reads: replays only ever replay each pinned node's FIRST output (main[0]), so a node fed by an IF's false branch or an error output gets nothing.`,
      );
    } else if (r.syntheticPins) log.ok(`instance run succeeded — synthetic pins (authored/scaffolded), so this proves executability, not output correctness (no per-node diff asserted)`);
    else if (r.ok) log.ok(`instance test matches the capture (${r.diffs.length} node${r.diffs.length === 1 ? "" : "s"} checked)`);
    else log.error(`instance test diverged: ${r.divergent.join(", ")}`);
  }
  if (r.firstIterationOnly) {
    log.warn(`this workflow has a loop (splitInBatches) — the run executed all iterations on the instance, but the diff above compares only each node's FIRST run; later iterations are not checked`);
  }
  if (r.localDiffersFromTested) {
    log.warn(`local code differs from the draft — this tested the draft, NOT your local code; run \`n8n-decanter push\` first to test local changes`);
  }
  log.info(`the live (published) version was never affected — test_workflow runs the draft`);
}
