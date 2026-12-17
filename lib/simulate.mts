// Route B recipe validated by the Plan 7 spike (2026-07-20): `n8n execute`
// does NOT honor a workflow's `pinData` in CLI mode, and it needs a real
// trigger node as entry point. So pinning is done by *node replacement* — the
// trigger and each network node become a name-preserving Code node that
// `return`s the captured items — plus a synthetic manual-trigger entry point.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runEngine, startViewer } from "./engine.mts";
import { EXECUTIONS_DIR, SCENARIOS_DIR, warnStaleCaptures } from "./executions.mts";
import type { PinDataScaffold } from "./mcp.mts";
import { buildNodeCode } from "./push.mts";
import { readState } from "./state.mts";
import type { Execution, Log, NodeParameters, Workflow, WorkflowNode } from "./types.mts";
import { canonicalJson, findBranchReads, forEachConnectionTarget, isJsCodeNode, kebabCase, placeholderFile } from "./util.mts";

export const SIM_START_NODE = "__sim_start__";
export const SIM_CAP_PREFIX = "__sim_cap__";

export const SIM_OUT_PREFIX = "__sim_out__";

export const PURE_NODE_TYPES: ReadonlySet<string> = new Set(
  ["code", "set", "if", "switch", "filter", "merge", "sort", "limit", "aggregate",
    "splitOut", "removeDuplicates", "renameKeys", "dateTime", "noOp"]
    .map((t) => `n8n-nodes-base.${t}`),
);

export function isPureNode(node: WorkflowNode): boolean {
  return PURE_NODE_TYPES.has(node.type);
}

export const LOOP_DRIVER_TYPES: ReadonlySet<string> = new Set(["n8n-nodes-base.splitInBatches"]);

export function isLoopDriver(node: WorkflowNode): boolean {
  return LOOP_DRIVER_TYPES.has(node.type);
}

export interface RunItem {
  json?: unknown;
  pairedItem?: unknown;
  [key: string]: unknown;
}

export type Provenance = "capture" | "authored" | "scaffolded";

export interface GapContext {
  node: string;
  type: string;
  parameters: NodeParameters;
  input: RunItem[];
  expectedSchema?: unknown;
}

export class SimulationGapError extends Error {
  readonly gaps: GapContext[];
  constructor(message: string, gaps: GapContext[]) {
    super(message);
    this.name = "SimulationGapError";
    this.gaps = gaps;
  }
}

export interface Simulation {
  workflow: Workflow;
  pinned: string[];
  pure: string[];
  loops: string[];
  captured: Map<string, RunItem[]>;
  splitOutputs: string[];
  bestEffortLoop?: boolean;
  loopIterations?: number;
}

type NodeRun = { data?: { main?: Array<Array<RunItem> | null> } };
export type RunData = Record<string, NodeRun[]>;

function runDataOf(exec: Execution, execId: string): RunData {
  const rd = (exec as { data?: { resultData?: { runData?: unknown } } }).data?.resultData?.runData;
  if (!rd || typeof rd !== "object" || Array.isArray(rd)) {
    throw new Error(`execution ${execId}: no resultData.runData object — capture is empty or malformed (re-fetch with "executions")`);
  }
  return rd as RunData;
}

export function firstRunItems(runs: NodeRun[] | undefined, outputIndex = 0): RunItem[] | undefined {
  if (!runs || runs.length === 0) return undefined;
  const main = runs[0]?.data?.main;
  if (!Array.isArray(main)) return [];
  const out = main[outputIndex];
  return Array.isArray(out) ? out : [];
}

export function populatedOutputs(runs: NodeRun[] | undefined): number[] {
  if (!runs || runs.length === 0) return [];
  const main = runs[0]?.data?.main;
  if (!Array.isArray(main)) return [];
  const indices: number[] = [];
  main.forEach((items, i) => {
    if (Array.isArray(items) && items.length > 0) indices.push(i);
  });
  return indices;
}

export type SimSource = "capture" | "scenario";

function sourceName(ref: string, source: SimSource): string {
  return source === "scenario" ? kebabCase(ref) : ref;
}

export function sourceFile(dir: string, ref: string, source: SimSource): string | null {
  const sub = source === "scenario" ? SCENARIOS_DIR : EXECUTIONS_DIR;
  const file = path.join(dir, sub, `${sourceName(ref, source)}.json`);
  return existsSync(file) ? file : null;
}

export function readCapture(dir: string, ref: string, source: SimSource): { exec: Execution; runData: RunData } {
  const file = sourceFile(dir, ref, source);
  if (!file) {
    throw new Error(source === "scenario"
      ? `scenario "${ref}" not found under ${SCENARIOS_DIR}/ — create it first: n8n-decanter scenario create <ref> ${ref}`
      : `execution ${ref} not captured under ${EXECUTIONS_DIR}/ — fetch it first: n8n-decanter executions <ref>`);
  }
  let exec: Execution;
  try {
    exec = JSON.parse(readFileSync(file, "utf8")) as Execution;
  } catch (err) {
    throw new Error(`corrupt ${source} ${file} (${(err as Error).message})`);
  }
  validateScenarioRunData(exec, ref);
  return { exec, runData: runDataOf(exec, ref) };
}

export function readScenarioMeta(exec: Execution): ScenarioMeta | undefined {
  return readScenarioMarker(exec)?.meta;
}

export function readScenarioMarker(exec: Execution): { meta: ScenarioMeta; key: "_decanterScenario" | "_decanterMock" } | undefined {
  const e = exec as { _decanterScenario?: ScenarioMeta; _decanterMock?: ScenarioMeta };
  if (e._decanterScenario) return { meta: e._decanterScenario, key: "_decanterScenario" };
  if (e._decanterMock) return { meta: e._decanterMock, key: "_decanterMock" };
  return undefined;
}

export function scenarioProvenance(exec: Execution): Map<string, Provenance> {
  const out = new Map<string, Provenance>();
  const runData = (exec as { data?: { resultData?: { runData?: unknown } } }).data?.resultData?.runData;
  if (runData && typeof runData === "object" && !Array.isArray(runData)) {
    for (const node of Object.keys(runData as Record<string, unknown>)) out.set(node, "capture");
  }
  for (const f of readScenarioMeta(exec)?.fill ?? []) {
    if (typeof f.node === "string") out.set(f.node, f.expectedSchema !== undefined ? "scaffolded" : "authored");
  }
  return out;
}

export function scenarioIsSynthetic(exec: Execution): boolean {
  return (readScenarioMeta(exec)?.fill?.length ?? 0) > 0;
}

export function validateScenarioRunData(exec: Execution, slug: string): void {
  const marker = readScenarioMarker(exec);
  if (marker === undefined) return;
  const { meta, key: markerKey } = marker;
  const runData = (exec as { data?: { resultData?: { runData?: unknown } } }).data?.resultData?.runData;
  const problems: string[] = [];
  if (runData && typeof runData === "object" && !Array.isArray(runData)) {
    for (const [node, runs] of Object.entries(runData as Record<string, unknown>)) {
      if (!Array.isArray(runs)) { problems.push(`${node}: runData["${node}"] must be an array of runs`); continue; }
      runs.forEach((r, ri) => {
        const main = (r as { data?: { main?: unknown } })?.data?.main;
        if (main === undefined) return;
        if (!Array.isArray(main)) { problems.push(`${node} run ${ri}: data.main must be an array of outputs`); return; }
        main.forEach((out, oi) => {
          if (out === null) return;
          if (!Array.isArray(out)) { problems.push(`${node} run ${ri} output ${oi}: must be an array of items (or null)`); return; }
          out.forEach((it, ii) => {
            if (!it || typeof it !== "object" || Array.isArray(it)) problems.push(`${node} run ${ri} item ${ii}: each item must be an object`);
            else if (!("json" in it)) problems.push(`${node} run ${ri} item ${ii}: each item needs a "json" field`);
          });
        });
      });
    }
  }
  const rd = runData as RunData | undefined;
  const missing: string[] = [];
  const emptyEntry: string[] = [];
  for (const f of meta.fill ?? []) {
    if (typeof f.node !== "string" || firstRunItems(rd?.[f.node]) !== undefined) continue;
    (Array.isArray(rd?.[f.node]) ? emptyEntry : missing).push(f.node);
  }
  if (missing.length > 0) {
    problems.push(`incomplete: add runData for ${missing.join(", ")} (still listed in ${markerKey}.fill)`);
  }
  if (emptyEntry.length > 0) {
    problems.push(`incomplete: ${emptyEntry.join(", ")} has an EMPTY runs array — write one run with the items it should emit, or \`[{"data":{"main":[[]]}}]\` to say it emits nothing (listed in ${markerKey}.fill)`);
  }
  if (problems.length > 0) {
    throw new Error(`scenario ${SCENARIOS_DIR}/${kebabCase(slug)}.json is invalid:\n  - ${problems.join("\n  - ")}\n  expected per node: runData["<node>"] = [ { "data": { "main": [ [ { "json": { … } } ] ] } } ]`);
  }
}

function connectedTargets(connections: Record<string, unknown>): Set<string> {
  const targets = new Set<string>();
  forEachConnectionTarget(connections, (t) => {
    if (typeof t.node === "string") targets.add(t.node);
  });
  return targets;
}

function reachableInCapture(target: string, connections: Record<string, unknown>, runData: RunData): boolean {
  let reachable = false;
  forEachConnectionTarget(connections, (t, source, type, outputIndex) => {
    if (t.node !== target || type !== "main" || reachable) return;
    const items = firstRunItems(runData[source], outputIndex);
    if (items && items.length > 0) reachable = true;
  });
  return reachable;
}

function capturedInputFor(target: string, connections: Record<string, unknown>, runData: RunData): RunItem[] {
  const input: RunItem[] = [];
  forEachConnectionTarget(connections, (t, source, type, outputIndex) => {
    if (t.node !== target || type !== "main") return;
    const items = firstRunItems(runData[source], outputIndex);
    if (items) input.push(...items);
  });
  return input;
}

function readBatchSize(node: WorkflowNode): number {
  const bs = (node.parameters as { batchSize?: unknown }).batchSize;
  return typeof bs === "number" && Number.isInteger(bs) && bs > 0 ? bs : 1;
}

function capLoopDrivers(nodes: WorkflowNode[], connections: Record<string, unknown>, drivers: string[]): void {
  for (const driver of drivers) {
    const driverNode = nodes.find((n) => n.name === driver);
    if (!driverNode) continue;
    const capName = `${SIM_CAP_PREFIX}${driver}`;
    const pos = (driverNode as { position?: [number, number] }).position ?? [0, 0];
    forEachConnectionTarget(connections, (t, _source, type) => {
      if (type === "main" && t.node === driver) t.node = capName;
    });
    connections[capName] = { main: [[{ node: driver, type: "main", index: 0 }]] };
    nodes.push({
      id: `${SIM_CAP_PREFIX}${driverNode.id}`, name: capName,
      type: "n8n-nodes-base.limit", typeVersion: 1,
      position: [pos[0] - 120, pos[1] - 80], parameters: { maxItems: readBatchSize(driverNode) },
    });
  }
}

function emitCode(items: RunItem[]): string {
  const payload = items.map((it) => {
    const entry: { json?: unknown; binary?: unknown; pairedItem?: unknown } = {};
    entry.json = it.json;
    // Carry `binary` through unchanged, inline or reference (Plan 94): a
    // stand-in that dropped it would make every downstream `getBinaryData`
    // call fail, and n8n reads by `id` whenever one is present, so stripping
    // it would turn a readable-elsewhere reference into a dead one. Presence
    // checks (item count, `json` payload) keep working either way.
    if (it.binary !== undefined) entry.binary = it.binary;
    if (it.pairedItem !== undefined) entry.pairedItem = it.pairedItem;
    return entry;
  });
  return `return ${JSON.stringify(payload)};\n`;
}

function guardCode(name: string): string {
  return `throw new Error(${JSON.stringify(`[decanter simulate] network node "${name}" has no pinned data and was reached unexpectedly — re-capture the execution or add it to the scenario`)});\n`;
}

function offsetPosition(original: WorkflowNode, outputIndex: number): [number, number] {
  const [x, y] = ((original as { position?: [number, number] }).position ?? [0, 0]);
  return [x, y + 140 * outputIndex];
}

function replacementNode(original: WorkflowNode, jsCode: string): WorkflowNode {
  return {
    id: original.id,
    name: original.name,
    type: "n8n-nodes-base.code",
    typeVersion: 2,
    position: (original as { position?: unknown }).position ?? [0, 0],
    parameters: { jsCode },
    ...(original.disabled ? { disabled: true } : {}),
  };
}

interface OutputSplit {
  node: string;
  outputIndex: number;
  standIn: string;
}

function outputStandInName(node: string, outputIndex: number): string {
  return `${SIM_OUT_PREFIX}${outputIndex}__${node}`;
}

function splitPinnedOutputs(connections: Record<string, unknown>, splits: OutputSplit[]): void {
  for (const { node, outputIndex, standIn } of splits) {
    const feeders: Array<Array<{ node: string; type: string; index: number }>> = [];
    for (const conn of Object.values(connections)) {
      const groups = (conn as { main?: unknown }).main;
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (Array.isArray(group) && group.some((t) => (t as { node?: unknown }).node === node)) feeders.push(group as Array<{ node: string; type: string; index: number }>);
      }
    }
    const own = connections[node] as { main?: Array<Array<{ node: string; type: string; index: number }> | null> } | undefined;
    const group = own?.main?.[outputIndex];
    connections[standIn] = { main: [Array.isArray(group) ? group.map((t) => ({ ...t })) : []] };
    if (own?.main !== undefined && Array.isArray(group)) own.main[outputIndex] = [];
    for (const feeder of feeders) feeder.push({ node: standIn, type: "main", index: 0 });
  }
}

export async function buildSimulation(
  dir: string,
  ref: string,
  log: Log,
  opts: { source?: SimSource; allowMultiBatch?: boolean } = {},
): Promise<Simulation> {
  const source = opts.source ?? "capture";
  const wfFile = path.join(dir, "workflow.json");
  if (!existsSync(wfFile)) throw new Error(`no workflow.json in ${dir} — pull the workflow first`);
  const wf = JSON.parse(readFileSync(wfFile, "utf8")) as Workflow;
  if (readState(dir) === null) throw new Error(`no .decanter.json in ${dir} — pull the workflow first`);

  const { exec, runData } = readCapture(dir, ref, source);
  warnStaleCaptures(dir, [exec], log);

  const byName = new Map(wf.nodes.map((n) => [n.name, n]));
  const multiIteration = Object.entries(runData)
    .filter(([name, runs]) => {
      if (!Array.isArray(runs) || runs.length <= 1) return false;
      const node = byName.get(name);
      return !(node && isLoopDriver(node)) || runs.length > 2;
    })
    .map(([n]) => n);
  const bestEffortLoop = multiIteration.length > 0 && opts.allowMultiBatch === true;
  if (multiIteration.length > 0 && !bestEffortLoop) {
    throw new Error(`loop workflows are out of scope (v1): only single-iteration loops replay — node(s) ran across multiple iterations in ${ref}: ${multiIteration.join(", ")}`);
  }
  const loopIterations = bestEffortLoop
    ? Math.max(...Object.entries(runData).map(([name, runs]) => {
        if (!Array.isArray(runs)) return 0;
        const node = byName.get(name);
        return node && isLoopDriver(node) ? Math.max(0, runs.length - 1) : runs.length;
      }))
    : undefined;

  const itemsFor = (name: string): RunItem[] | undefined => firstRunItems(runData[name]);

  const captured = new Map<string, RunItem[]>();
  const splits: OutputSplit[] = [];
  const pinned: string[] = [];
  const pure: string[] = [];
  const loopDrivers: string[] = [];
  const gaps: GapContext[] = [];
  const nodes: WorkflowNode[] = [];

  for (const node of wf.nodes) {
    const disabled = node.disabled === true;
    if (isLoopDriver(node)) {
      loopDrivers.push(node.name);
      nodes.push(stripCredentials(structuredClone(node)));
      continue;
    }
    if (isPureNode(node)) {
      pure.push(node.name);
      const clone = stripCredentials(structuredClone(node));
      if (isJsCodeNode(clone)) {
        const file = placeholderFile(clone);
        if (file !== null) clone.parameters.jsCode = (await buildNodeCode(dir, file, log)).jsCode;
      }
      nodes.push(clone);
      const items = firstRunItems(runData[node.name]);
      if (items) captured.set(node.name, items);
      continue;
    }
    const items = itemsFor(node.name);
    if (items) {
      pinned.push(node.name);
      captured.set(node.name, items);
      nodes.push(replacementNode(node, emitCode(items)));
      for (const outputIndex of populatedOutputs(runData[node.name])) {
        if (outputIndex === 0) continue;
        const standIn = outputStandInName(node.name, outputIndex);
        splits.push({ node: node.name, outputIndex, standIn });
        nodes.push({
          ...replacementNode(node, emitCode(firstRunItems(runData[node.name], outputIndex) ?? [])),
          id: standIn,
          name: standIn,
          position: offsetPosition(node, outputIndex),
        });
      }
    } else if (!disabled && reachableInCapture(node.name, wf.connections, runData)) {
      gaps.push({ node: node.name, type: node.type, parameters: node.parameters, input: capturedInputFor(node.name, wf.connections, runData) });
      nodes.push(replacementNode(node, guardCode(node.name)));
    } else {
      nodes.push(replacementNode(node, guardCode(node.name)));
    }
  }

  if (gaps.length > 0) {
    const names = gaps.map((g) => g.node).join(", ");
    throw new SimulationGapError(
      source === "scenario"
        ? `scenario "${ref}" does not cover network node(s) reached by the replay: ${names} — they are NOT listed in the scenario's "fill", so add each one yourself under data.resultData.runData["<node>"] in ${SCENARIOS_DIR}/${sourceName(ref, "scenario")}.json, or let \`n8n-decanter scenario create <workflow> "${ref}" --extend\` list them for you. Validate offline with: n8n-decanter scenario check <workflow> ${ref}.`
        : `network node(s) reached with no captured data: ${names} — create a committed, fillable scenario with \`n8n-decanter scenario create <workflow> --execution ${ref}\`, add their runData, and replay with \`preflight --simulate --scenario <slug>\`. The scenario is edited locally — the CLI never calls a model.`,
      gaps,
    );
  }

  const connections: Record<string, unknown> = structuredClone(wf.connections) ?? {};
  if (splits.length > 0) splitPinnedOutputs(connections, splits);
  if (bestEffortLoop) capLoopDrivers(nodes, connections, loopDrivers);
  const targets = connectedTargets(connections);
  const entries = nodes.filter((n) => n.disabled !== true && !targets.has(n.name)).map((n) => n.name);
  const startNode: WorkflowNode = {
    id: SIM_START_NODE, name: SIM_START_NODE, type: "n8n-nodes-base.manualTrigger",
    typeVersion: 1, position: [-260, 0], parameters: {},
  };
  connections[SIM_START_NODE] = { main: [entries.map((node) => ({ node, type: "main", index: 0 }))] };

  const simWorkflow: Workflow = {
    ...wf,
    nodes: [startNode, ...nodes],
    connections,
    active: false,
  };

  assertDryRunSafe(simWorkflow);

  const loopNote = loopDrivers.length > 0
    ? `, ${loopDrivers.length} loop driver(s) run for real (${bestEffortLoop ? `capped to iteration 1 of ${loopIterations}` : "single-iteration"})`
    : "";
  const splitOutputs = splits.map((s) => `${s.node} output ${s.outputIndex}`);
  const splitNote = splitOutputs.length > 0 ? `, ${splitOutputs.length} extra output(s) replayed through a stand-in: ${splitOutputs.join(", ")}` : "";
  log.info(`simulation: ${pure.length} node(s) execute for real, ${pinned.length} pinned from ${source} ${ref}${loopNote}${splitNote}`);
  return { workflow: simWorkflow, pinned, pure, loops: loopDrivers, captured, splitOutputs, bestEffortLoop, loopIterations };
}

export async function detectGaps(dir: string, ref: string, log: Log, source: SimSource = "capture"): Promise<GapContext[]> {
  try {
    await buildSimulation(dir, ref, log, { source });
    return [];
  } catch (err) {
    if (err instanceof SimulationGapError) return err.gaps;
    throw err;
  }
}

export interface ScenarioMeta {
  source: "capture" | "scaffold" | "capture+scaffold";
  sourceExecution?: string;
  createdAt: string;
  workflowVersionId?: string;
  guidance: string;
  fill: Array<{ node: string; type: string; parameters: NodeParameters; inputSample: unknown[]; expectedSchema?: unknown }>;
  notExercised?: string[];
}

const NO_SCHEMA_HINT = { $comment: "no schema available from n8n — author a single empty item: [ { \"json\": {} } ]" };

function pinnableNodes(wf: Workflow): WorkflowNode[] {
  return (wf.nodes ?? []).filter((n) => n.disabled !== true && !isPureNode(n) && !isLoopDriver(n));
}

export function testPinGaps(wf: Workflow, runData: RunData): string[] {
  return pinnableNodes(wf)
    .filter((n) => firstRunItems(runData[n.name]) === undefined)
    .map((n) => n.name);
}

function notExercisedRun(): NodeRun[] {
  return [{ data: { main: [[]] } }];
}

export async function writeScenario(
  dir: string,
  opts: { execId?: string; slug: string; scaffold?: PinDataScaffold; scaffoldRequested?: boolean; extend?: boolean },
  log: Log,
): Promise<{ slug: string; file: string; gaps: string[]; coverage?: PinDataScaffold["coverage"] }> {
  const name = kebabCase(opts.slug);
  const scenarioFile = path.join(dir, SCENARIOS_DIR, `${name}.json`);
  if (existsSync(scenarioFile) && opts.extend !== true) {
    throw new Error(`scenario "${name}" already exists: ${path.relative(process.cwd(), scenarioFile)} — edit it directly, add --extend to top it up with nodes it is missing, or delete it to regenerate`);
  }
  if (opts.extend === true) return extendScenario(dir, name, scenarioFile, log);
  const wfFile = path.join(dir, "workflow.json");
  if (!existsSync(wfFile)) throw new Error(`no workflow.json in ${dir} — pull the workflow first`);
  const wf = JSON.parse(readFileSync(wfFile, "utf8")) as Workflow;

  const schemaByNode = new Map<string, unknown>();
  if (opts.scaffold) {
    for (const [node, schema] of Object.entries(opts.scaffold.nodeSchemasToGenerate)) schemaByNode.set(node, schema);
    for (const node of opts.scaffold.nodesWithoutSchema) if (!schemaByNode.has(node)) schemaByNode.set(node, NO_SCHEMA_HINT);
  }

  let baseExec: Execution & { workflowData?: unknown };
  let gaps: GapContext[];
  let overallSource: ScenarioMeta["source"];
  if (opts.execId !== undefined) {
    const rawFile = path.join(dir, EXECUTIONS_DIR, `${opts.execId}.json`);
    if (!existsSync(rawFile)) {
      throw new Error(`execution ${opts.execId} not captured under ${EXECUTIONS_DIR}/ — fetch it first: n8n-decanter executions <ref>`);
    }
    try {
      baseExec = JSON.parse(readFileSync(rawFile, "utf8")) as Execution;
    } catch (err) {
      throw new Error(`corrupt capture ${rawFile} (${(err as Error).message})`);
    }
    gaps = await detectGaps(dir, opts.execId, log, "capture");
    overallSource = opts.scaffold ? "capture+scaffold" : "capture";
  } else {
    if (!opts.scaffold && opts.scaffoldRequested !== true) {
      throw new Error("scenario create with no --execution needs --scaffold — or fetch a capture first with `n8n-decanter executions <ref>`");
    }
    baseExec = { id: name, mode: "manual", workflowVersionId: typeof wf.versionId === "string" ? wf.versionId : undefined, data: { resultData: { runData: {} } } } as unknown as Execution;
    gaps = pinnableNodes(wf).map((n) => ({ node: n.name, type: n.type, parameters: n.parameters, input: [] }));
    overallSource = "scaffold";
  }

  const fill = gaps.map((g) => {
    const schema = schemaByNode.get(g.node);
    return { node: g.node, type: g.type, parameters: g.parameters, inputSample: g.input.map((i) => i.json), ...(schema !== undefined ? { expectedSchema: schema } : {}) };
  });

  const baseRunData = ((baseExec as { data?: { resultData?: { runData?: RunData } } }).data?.resultData?.runData ?? {}) as RunData;
  const gapNames = new Set(gaps.map((g) => g.node));
  const notExercised = pinnableNodes(wf)
    .map((n) => n.name)
    .filter((n) => !gapNames.has(n) && firstRunItems(baseRunData[n]) === undefined);
  for (const node of notExercised) baseRunData[node] = notExercisedRun();
  const wfVersion = typeof (baseExec as { workflowVersionId?: unknown }).workflowVersionId === "string"
    ? (baseExec as { workflowVersionId: string }).workflowVersionId
    : (typeof wf.versionId === "string" ? wf.versionId : undefined);
  const meta: ScenarioMeta = {
    source: overallSource,
    ...(opts.execId !== undefined ? { sourceExecution: opts.execId } : {}),
    createdAt: new Date().toISOString().slice(0, 10),
    ...(wfVersion !== undefined ? { workflowVersionId: wfVersion } : {}),
    guidance: gaps.length > 0
      ? `Scenario pin data — synthetic, not a full real capture. For each node in "fill", add data.resultData.runData["<node>"] = [ { "data": { "main": [ [ { "json": { …the output it should emit… } } ] ] } } ], using its type/parameters/inputSample${opts.scaffold ? "/expectedSchema" : ""} as context. Keep the "fill" list as-is — it records which nodes are synthetic (provenance) and is what "scenario check" validates. Validate offline: n8n-decanter scenario check <workflow> ${name}. Then replay: n8n-decanter preflight <workflow> --simulate --scenario ${name}.`
      : `Committed, reproducible copy of capture ${opts.execId} — no gaps to fill.`,
    fill,
    ...(notExercised.length > 0 ? { notExercised } : {}),
  };
  mkdirSync(path.dirname(scenarioFile), { recursive: true });
  const { workflowData: _dropped, ...cleanExec } = baseExec;
  const payload = JSON.stringify({ ...cleanExec, _decanterScenario: meta }, null, 2) + "\n";
  writeFileSync(scenarioFile, payload);
  const bytes = Buffer.byteLength(payload);
  reportPinnedBinaryReferences(wf, baseRunData, name, log);

  const rel = path.relative(process.cwd(), scenarioFile);
  const seededFrom = opts.execId !== undefined
    ? `capture ${opts.execId}`
    : opts.scaffold
      ? "workflow schemas"
      : "this workflow's own nodes (no schemas — offline)";
  const size = bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (gaps.length > 0) {
    log.info(`scenario "${name}" written from ${seededFrom} -> ${rel} (${size})`);
    if (opts.scaffold) log.info(`scaffold coverage: ${opts.scaffold.coverage.withSchemaFromExecution + opts.scaffold.coverage.withSchemaFromDefinition} with schema, ${opts.scaffold.coverage.withoutSchema} without, ${opts.scaffold.coverage.skipped} run for real (of ${opts.scaffold.coverage.total})`);
    log.warn(`author runData for ${gaps.length} node${gaps.length === 1 ? "" : "s"}: ${gaps.map((g) => g.node).join(", ")} — see "_decanterScenario", validate with \`scenario check ${name}\`, then \`preflight --simulate --scenario ${name}\``);
  } else {
    log.ok(`scenario "${name}" written from ${seededFrom} -> ${rel} (${size}) — no gaps; replay with \`preflight --simulate --scenario ${name}\``);
  }
  if (bytes > 1024 * 1024) {
    log.warn(`that scenario is ${size} and \`scenarios/\` is TRACKED — nothing is committed yet, but the next pull or push auto-commits the whole workflow folder and it lands in git history permanently. Before that: cut items out of "data.resultData.runData" by hand (the file is indented for exactly that), or re-create it with \`--scaffold\` instead of \`--execution\` — that carries no capture data at all, and you author the pins.`);
  }
  if (notExercised.length > 0) {
    log.info(`pinned ${notExercised.length} node${notExercised.length === 1 ? "" : "s"} to an EMPTY run — the capture never reached ${notExercised.length === 1 ? "it" : "them"}: ${notExercised.join(", ")}. That is what makes this scenario usable with \`test\` too; review the claim, and give one real output if a branch should have run.`);
  }
  if (opts.execId !== undefined) log.warn("scenario copies real captured data — review for credentials/PII before committing");
  return { slug: name, file: scenarioFile, gaps: gaps.map((g) => g.node), coverage: opts.scaffold?.coverage };
}

function extendScenario(dir: string, name: string, scenarioFile: string, log: Log): { slug: string; file: string; gaps: string[] } {
  if (!existsSync(scenarioFile)) {
    throw new Error(`no scenario "${name}" to extend under ${SCENARIOS_DIR}/ — create it first: n8n-decanter scenario create <workflow> "${name}" --execution <id>`);
  }
  const wfFile = path.join(dir, "workflow.json");
  if (!existsSync(wfFile)) throw new Error(`no workflow.json in ${dir} — pull the workflow first`);
  const wf = JSON.parse(readFileSync(wfFile, "utf8")) as Workflow;
  const exec = JSON.parse(readFileSync(scenarioFile, "utf8")) as Execution & { _decanterScenario?: ScenarioMeta };
  const meta = readScenarioMeta(exec);
  if (meta === undefined) throw new Error(`${path.relative(process.cwd(), scenarioFile)} has no "_decanterScenario" block — it is a raw capture, not a scenario`);

  const runData = ((exec as { data?: { resultData?: { runData?: RunData } } }).data?.resultData?.runData ?? {}) as RunData;
  const listed = new Set(meta.fill.map((f) => f.node));
  const missing = pinnableNodes(wf).filter((n) => !listed.has(n.name) && firstRunItems(runData[n.name]) === undefined);
  if (missing.length === 0) {
    log.ok(`scenario "${name}" already covers every pinnable node — nothing to add`);
    return { slug: name, file: scenarioFile, gaps: [] };
  }

  const added = missing.map((n) => ({ node: n.name, type: n.type, parameters: n.parameters, inputSample: [] as unknown[] }));
  const next: ScenarioMeta = { ...meta, fill: [...meta.fill, ...added] };
  writeFileSync(scenarioFile, JSON.stringify({ ...exec, _decanterScenario: next }, null, 2) + "\n");
  log.warn(`added ${added.length} node${added.length === 1 ? "" : "s"} to "${name}": ${added.map((a) => a.node).join(", ")} — author their runData, then \`scenario check ${name}\``);
  return { slug: name, file: scenarioFile, gaps: added.map((a) => a.node) };
}

export function listScenarioSlugs(dir: string): string[] {
  const scenariosDir = path.join(dir, SCENARIOS_DIR);
  if (!existsSync(scenariosDir)) return [];
  return readdirSync(scenariosDir).filter((e) => e.endsWith(".json")).map((e) => e.slice(0, -5)).sort();
}

function reportTestReadiness(wf: Workflow, runData: RunData, slug: string, log: Log): void {
  const missing = testPinGaps(wf, runData);
  if (missing.length === 0) {
    log.info(`scenario "${slug}": also complete for \`test\` (every pinnable node has data)`);
    return;
  }
  log.warn(
    `scenario "${slug}": complete for \`preflight --simulate\`, but \`test\` needs ${missing.length} more node${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}. ` +
      `\`test\` pins EVERY non-pure node because it runs on the live instance with real credentials. Add them with: n8n-decanter scenario create <workflow> "${slug}" --extend`,
  );
}

function readSnapshot(dir: string): Workflow | null {
  const wfFile = path.join(dir, "workflow.json");
  if (!existsSync(wfFile)) return null;
  try {
    return JSON.parse(readFileSync(wfFile, "utf8")) as Workflow;
  } catch {
    return null;
  }
}

/**
 * Say out loud what the **instance** replay is about to throw away (Plan 66).
 *
 * A scenario may carry items on several outputs, and `validateScenarioRunData`
 * checks every one of them and reports `✓ valid`. `preflight --simulate` now
 * honours that (task 3: each extra output replays through its own stand-in —
 * decanter owns the sim's topology), but **`test` cannot**: it hands n8n a
 * `pinData` map, which is one flat items array per node with no output
 * dimension. So the same scenario is faithful offline and truncated on the
 * instance, and the author who filled an error branch gets a run where the
 * nodes behind it receive nothing — which n8n calls success.
 *
 * Two warnings, both offline, both reported rather than enforced: the
 * multi-output pins themselves, and any node source reading a non-first output
 * of a pinned node (`$('X').all(1)`) — the second is what would have named the
 * cause in the field report this plan comes from.
 */
function reportReplayTruncation(dir: string, wf: Workflow, runData: RunData, slug: string, log: Log): void {
  const pinnedWithItems = new Set(Object.keys(runData).filter((n) => populatedOutputs(runData[n]).length > 0));
  for (const [node, runs] of Object.entries(runData)) {
    const outs = populatedOutputs(runs);
    if (outs.length < 2) continue;
    log.warn(
      `scenario "${slug}": "${node}" has items on outputs ${outs.join(", ")}. \`preflight --simulate\` replays all of them (each extra output gets its own stand-in), ` +
        `but \`test\` pins ONE items array per node — n8n's pinData has no output dimension — so on the instance the items on output${outs.length > 2 ? "s" : ""} ${outs.slice(1).join(", ")} are dropped ` +
        `and whatever they feed receives nothing.`,
    );
  }
  for (const node of wf.nodes) {
    if (!isJsCodeNode(node)) continue;
    const file = placeholderFile(node);
    if (file === null) continue;
    const abs = path.join(dir, file);
    if (!existsSync(abs)) continue;
    let source: string;
    try {
      source = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    for (const read of findBranchReads(source)) {
      if (!pinnedWithItems.has(read.name)) continue;
      const covered = populatedOutputs(runData[read.name]).includes(read.output);
      log.warn(
        `scenario "${slug}": ${file} calls ${read.ref} — on \`test\` that returns nothing, because n8n's pinData carries ONE items array per node (output 0) ` +
          `and "${read.name}" is pinned from this scenario, so this node emits nothing. ` +
          (covered
            ? `\`preflight --simulate\` does replay output ${read.output}, so run it there — or pin that output as its own node.`
            : `The scenario has no items on output ${read.output} either, so \`preflight --simulate\` replays nothing for it — add them, or pin that output as its own node.`),
      );
    }
  }
}

/**
 * One captured binary as it appears in run data: inline (base64 in `data`, no
 * `id`) or a reference (`id` like `database:…`, `filesystem-v2:…`, `s3:…`).
 * Only the `id` distinguishes the two — the mode is not part of the shape.
 */
function isBinaryReference(value: unknown): boolean {
  return typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string";
}

/**
 * Warn about pinned binaries that are **references** (Plan 94): the bytes live
 * only on the source instance — n8n resolves them by `id` — so a replay on
 * another instance (or `test` with `pinData`) cannot read them, even though
 * the items still *carry* the binary and presence checks pass. Kept in the
 * stand-in for exactly that reason; the reader just needs to know it will not
 * be readable there. Walks only **pinned** nodes — pure nodes run for real, so
 * their captured binaries never reach the engine and nothing is lost.
 * Warning only: exit codes and the valid/invalid count are unchanged.
 *
 * With `settings.binaryMode === "combined"`, n8n puts the same entries under
 * `json._files.<key>` instead of `binary.<key>` — flagged the same way.
 */
function reportPinnedBinaryReferences(wf: Workflow, runData: RunData, slug: string, log: Log): void {
  const combined = (wf.settings as { binaryMode?: unknown } | undefined)?.binaryMode === "combined";
  for (const node of pinnableNodes(wf)) {
    const items = firstRunItems(runData[node.name]);
    if (!items) continue;
    const refs = new Set<string>();
    for (const it of items) {
      const binary = (it as { binary?: unknown }).binary;
      if (binary && typeof binary === "object" && !Array.isArray(binary)) {
        for (const [key, entry] of Object.entries(binary as Record<string, unknown>)) {
          if (isBinaryReference(entry)) refs.add(key);
        }
      }
      if (combined) {
        const json = it.json;
        const files = json && typeof json === "object" && !Array.isArray(json) ? (json as { _files?: unknown })._files : undefined;
        if (files && typeof files === "object" && !Array.isArray(files)) {
          for (const [key, entry] of Object.entries(files as Record<string, unknown>)) {
            if (isBinaryReference(entry)) refs.add(key);
          }
        }
      }
    }
    if (refs.size === 0) continue;
    log.warn(
      `scenario "${slug}": ${node.name} carries binary ${[...refs].map((k) => `"${k}"`).join(", ")} only as a reference (id set) — the bytes live on the SOURCE instance and replay there cannot read them. ` +
        `For a portable scenario, inline the bytes as base64 in "data" and remove the "id" field.`,
    );
  }
}

export function checkScenarios(dir: string, slug: string | undefined, log: Log): number {
  const slugs = slug !== undefined ? [kebabCase(slug)] : listScenarioSlugs(dir);
  if (slugs.length === 0) {
    log.info(slug !== undefined ? `no scenario "${slug}" under ${SCENARIOS_DIR}/` : `no scenarios under ${SCENARIOS_DIR}/ — create one with: n8n-decanter scenario create <workflow>`);
    return 0;
  }
  let invalid = 0;
  for (const s of slugs) {
    const file = path.join(dir, SCENARIOS_DIR, `${s}.json`);
    if (!existsSync(file)) { log.error(`scenario "${s}": not found under ${SCENARIOS_DIR}/`); invalid++; continue; }
    try {
      const exec = JSON.parse(readFileSync(file, "utf8")) as Execution;
      validateScenarioRunData(exec, s);
      log.ok(`scenario "${s}": valid`);
      const wf = readSnapshot(dir);
      if (wf !== null) {
        const runData = ((exec as { data?: { resultData?: { runData?: RunData } } }).data?.resultData?.runData ?? {}) as RunData;
        reportTestReadiness(wf, runData, s, log);
        reportReplayTruncation(dir, wf, runData, s, log);
        reportPinnedBinaryReferences(wf, runData, s, log);
      }
    } catch (err) {
      log.error((err as Error).message);
      invalid++;
    }
  }
  return invalid;
}

function stripCredentials<T extends WorkflowNode>(node: T): T {
  delete (node as { credentials?: unknown }).credentials;
  return node;
}

export function assertDryRunSafe(wf: Workflow): void {
  for (const node of wf.nodes) {
    if ((node as { credentials?: unknown }).credentials !== undefined) {
      throw new Error(`simulation refused: node "${node.name}" still carries credentials`);
    }
    if (node.name === SIM_START_NODE || node.disabled === true) continue;
    if (!isPureNode(node) && !isLoopDriver(node)) {
      throw new Error(`simulation refused: node "${node.name}" (${node.type}) is not on the pure allowlist and was not pinned`);
    }
  }
}

export interface NodeDiff {
  node: string;
  equal: boolean;
  expected: unknown[];
  actual: unknown[];
}

export interface SimulationReport {
  execId: string;
  version: string;
  networkNone: boolean;
  pinned: string[];
  pure: string[];
  loops: string[];
  splitOutputs: string[];
  syntheticPins: boolean;
  provenance: Record<string, Provenance>;
  diffs: NodeDiff[];
  divergent: string[];
  engineOk: boolean;
  engineError?: string;
  ok: boolean;
  bestEffortLoop?: boolean;
  loopIterations?: number;
  url?: string;
  login?: { email: string; password: string };
}

export function diffItems(expected: RunItem[], actual: RunItem[]): boolean {
  const json = (items: RunItem[]) => items.map((i) => i.json);
  return canonicalJson(json(expected)) === canonicalJson(json(actual));
}

export async function runSimulation(
  dir: string,
  ref: string,
  opts: { version: string; source?: SimSource; networkNone?: boolean; viewer?: boolean },
  log: Log,
): Promise<SimulationReport> {
  const src: SimSource = opts.source ?? "capture";
  const sim = await buildSimulation(dir, ref, log, { source: src, allowMultiBatch: opts.viewer === true });
  const { exec } = readCapture(dir, ref, src);
  const provenanceMap = scenarioProvenance(exec);
  const syntheticPins = src === "scenario" && scenarioIsSynthetic(exec);
  const base = {
    execId: ref, version: opts.version, networkNone: opts.networkNone === true,
    pinned: sim.pinned, pure: sim.pure, loops: sim.loops, splitOutputs: sim.splitOutputs,
    syntheticPins, provenance: Object.fromEntries(provenanceMap),
  };

  if (sim.bestEffortLoop) {
    const viewer = opts.viewer ? await startViewer(sim.workflow, { version: opts.version }, log).catch((err: Error) => {
      log.warn(`could not start the browsable viewer (${err.message})`);
      return undefined;
    }) : undefined;
    return {
      ...base, diffs: [], divergent: [], engineOk: true, ok: true,
      bestEffortLoop: true, loopIterations: sim.loopIterations,
      url: viewer?.url, login: viewer?.login,
    };
  }

  const run = await runEngine(sim.workflow, { version: opts.version, networkNone: opts.networkNone }, log);
  const viewer = opts.viewer ? await startViewer(sim.workflow, { version: opts.version }, log).catch((err: Error) => {
    log.warn(`could not start the browsable viewer (${err.message}); the simulation result above still stands`);
    return undefined;
  }) : undefined;
  const diffs: NodeDiff[] = [];
  for (const node of sim.pure) {
    if ((provenanceMap.get(node) ?? "capture") !== "capture") continue;
    const expected = sim.captured.get(node);
    if (!expected) continue;
    const actual = run.runData.get(node) ?? [];
    diffs.push({ node, equal: diffItems(expected, actual), expected: expected.map((i) => i.json), actual: actual.map((i) => i.json) });
  }
  const divergent = diffs.filter((d) => !d.equal).map((d) => d.node);
  return {
    ...base, diffs, divergent,
    engineOk: run.ok, engineError: run.error,
    ok: run.ok && (syntheticPins || divergent.length === 0),
    url: viewer?.url, login: viewer?.login,
  };
}
