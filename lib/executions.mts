import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { N8nApi } from "./api.mts";
import { NOT_PULLED_HINT } from "./mcp.mts";
import { findWorkflowDir, listWorkflowDirs } from "./state.mts";
import type { Execution, Log, Workflow } from "./types.mts";

export const EXECUTIONS_DIR = "executions";
export const SCENARIOS_DIR = "scenarios";
export const LEGACY_MOCKS_DIR = "mocks";
export const LEGACY_FIXTURES_DIR = "fixtures";

export function migrateScenariosDir(dir: string, log: Log): void {
  const legacy = path.join(dir, LEGACY_MOCKS_DIR);
  if (!existsSync(legacy)) return;
  const target = path.join(dir, SCENARIOS_DIR);
  if (existsSync(target)) {
    throw new Error(
      `both ${LEGACY_MOCKS_DIR}/ (legacy) and ${SCENARIOS_DIR}/ exist in ${path.relative(process.cwd(), dir)} — ` +
        `move the ${LEGACY_MOCKS_DIR}/*.json files into ${SCENARIOS_DIR}/ and delete ${LEGACY_MOCKS_DIR}/`,
    );
  }
  renameSync(legacy, target);
  log.info(`migrated ${LEGACY_MOCKS_DIR}/ -> ${SCENARIOS_DIR}/ (mock -> scenario)`);
}

export function assertNoLegacyFixtures(dir: string): void {
  const fx = path.join(dir, LEGACY_FIXTURES_DIR);
  if (!existsSync(fx)) return;
  if (!readdirSync(fx).some((e) => e.endsWith(".json"))) return;
  throw new Error(
    `legacy ${LEGACY_FIXTURES_DIR}/ dir found in ${path.relative(process.cwd(), dir)} — per-node fixtures and the old \`--pin\` flag were removed (Plan 37). ` +
      `Recreate the data as a committed scenario (\`n8n-decanter scenario create <workflow> --execution <id>\`), then delete ${LEGACY_FIXTURES_DIR}/.`,
  );
}

export function latestCaptureId(dir: string): string | null {
  const outDir = path.join(dir, EXECUTIONS_DIR);
  if (!existsSync(outDir)) return null;
  let best: number | null = null;
  for (const entry of readdirSync(outDir)) {
    const m = entry.match(/^(\d+)\.json$/);
    if (m && (best === null || Number(m[1]) > best)) best = Number(m[1]);
  }
  return best === null ? null : String(best);
}

export function warnStaleCaptures(dir: string, executions: Execution[], log: Log): void {
  const wfFile = path.join(dir, "workflow.json");
  if (!existsSync(wfFile)) return;
  let draft: unknown;
  try {
    draft = (JSON.parse(readFileSync(wfFile, "utf8")) as Workflow).versionId;
  } catch {
    return;
  }
  if (typeof draft !== "string") return;
  const stale = new Set<string>();
  for (const exec of executions) {
    if (typeof exec.workflowVersionId === "string" && exec.workflowVersionId !== draft) stale.add(exec.workflowVersionId);
  }
  for (const ran of stale) {
    log.warn(`captured executions ran published version ${ran}; your draft is ${draft} — the data may not match the code you're editing`);
  }
}

function writeExecutionFiles(dir: string, executions: Execution[], log: Log): void {
  const outDir = path.join(dir, EXECUTIONS_DIR);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, ".gitignore"), "*\n");
  for (const exec of executions) {
    const file = path.join(outDir, `${exec.id}.json`);
    writeFileSync(file, JSON.stringify(exec, null, 2) + "\n");
    log.info(`wrote ${path.relative(process.cwd(), file)}${exec.status !== undefined ? ` (${exec.status})` : ""}`);
  }
}

export async function fetchExecutions(
  api: N8nApi,
  root: string,
  workflowId: string,
  { status, limit }: { status?: string; limit?: number },
  log: Log,
): Promise<void> {
  const dir = findWorkflowDir(root, workflowId, log);
  if (!dir) throw new Error(`workflow ${workflowId} not found under ${root} — ${NOT_PULLED_HINT}`);
  const executions = await api.listExecutions({ workflowId, status, limit });
  if (executions.length === 0) {
    log.info(`no executions on the server for ${workflowId}${status !== undefined ? ` with status "${status}"` : ""}`);
    return;
  }
  writeExecutionFiles(dir, executions, log);
  warnStaleCaptures(dir, executions, log);
  log.ok(`${executions.length} execution${executions.length === 1 ? "" : "s"} -> ${path.relative(process.cwd(), path.join(dir, EXECUTIONS_DIR))} (gitignored — temp data, "executions clean" removes it)`);
}

export async function fetchExecutionById(api: N8nApi, root: string, executionId: string, log: Log): Promise<void> {
  const exec = await api.getExecution(executionId);
  const workflowId = typeof exec.workflowId === "string" ? exec.workflowId : undefined;
  if (workflowId === undefined) throw new Error(`execution ${executionId}: response carries no workflowId — cannot place it`);
  const dir = findWorkflowDir(root, workflowId, log);
  if (!dir) throw new Error(`execution ${executionId} belongs to workflow ${workflowId}, which is not pulled under ${root} — ${NOT_PULLED_HINT}`);
  writeExecutionFiles(dir, [exec], log);
  warnStaleCaptures(dir, [exec], log);
  log.ok(`execution ${executionId} -> ${path.relative(process.cwd(), path.join(dir, EXECUTIONS_DIR))}`);
}

export function cleanExecutions(root: string, workflowIds: string[], log: Log): void {
  const dirs = workflowIds.length > 0
    ? workflowIds.map((id) => {
        const dir = findWorkflowDir(root, id, log);
        if (!dir) throw new Error(`workflow ${id} not found under ${root}`);
        return dir;
      })
    : listWorkflowDirs(root);
  let removed = 0;
  for (const dir of dirs) {
    const outDir = path.join(dir, EXECUTIONS_DIR);
    if (!existsSync(outDir)) continue;
    rmSync(outDir, { recursive: true, force: true });
    log.info(`removed ${path.relative(process.cwd(), outDir)}`);
    removed++;
  }
  if (removed === 0) log.info("no executions/ dirs to clean");
  else log.ok(`cleaned ${removed} executions dir${removed === 1 ? "" : "s"}`);
}
