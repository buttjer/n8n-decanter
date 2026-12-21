import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { compileNode, findBundleContext, isManagedSource } from "./compile.mts";
import { ForceableError } from "./errors.mts";
import { commitWorkflowDir, headCommit } from "./git.mts";
import { cliVersion } from "./init.mts";
import { publishedNote } from "./lifecycle.mts";
import { getWorkflowDetails, type McpClient, NOT_PULLED_HINT, publishWorkflowMcp, updateWorkflow, type McpOperation } from "./mcp.mts";
import { findWorkflowDir, readState, reconcileFileMapFromSnapshot, writeState } from "./state.mts";
import type { DecanterState, Log, Workflow } from "./types.mts";
import { isJsCodeNode, markerExtension, publicationState, sha256, splitMarker, withMarker } from "./util.mts";
import { validateWorkflowDir, type ValidationResult } from "./validate.mts";

export function assertCompliant({ errors, warnings }: ValidationResult, log: Log, what: string): void {
  for (const w of warnings) log.warn(w);
  if (errors.length === 0) return;
  for (const e of errors) log.error(e);
  throw new Error(`${what} does not comply with the decanter layout (${errors.length} problem${errors.length === 1 ? "" : "s"}) — fix the issues above, see also: n8n-decanter preflight --offline`);
}

export interface BuildStamp {
  cliVersion: string | null;
  commit: string | null;
  at: string | null;
}

export async function buildStamp(dir: string): Promise<BuildStamp> {
  const root = findBundleContext(dir).syncRoot ?? dir;
  return { cliVersion: cliVersion(), commit: await headCommit(root), at: new Date().toISOString().slice(0, 16) + "Z" };
}

function sourcePathFor(dir: string, file: string): string {
  const root = findBundleContext(dir).syncRoot;
  const rel = root === null ? path.join(path.basename(dir), file) : path.relative(root, path.join(dir, file));
  return rel.split(path.sep).join("/");
}

export async function buildNodeCode(dir: string, file: string, log?: Log, opts?: { quietImportWarnings?: boolean; stamp?: BuildStamp }): Promise<{ jsCode: string; hash: string }> {
  const filePath = path.join(dir, file);
  if (!existsSync(filePath)) throw new Error(`referenced node file missing: ${filePath}`);
  if (isManagedSource(filePath)) {
    return withMarker(await compileNode(filePath, log, opts), { sourcePath: sourcePathFor(dir, file), ...opts?.stamp });
  }
  const jsCode = readFileSync(filePath, "utf8");
  return { jsCode, hash: sha256(jsCode) };
}

function codeDrift(remoteHash: string, localHash: string, lastPushedHash: string | undefined): boolean {
  return lastPushedHash !== undefined && remoteHash !== lastPushedHash && remoteHash !== localHash;
}

function assertNoDrift(problems: string[], force: boolean, log: Log): void {
  if (problems.length === 0) return;
  for (const p of problems) log[force ? "warn" : "error"](p);
  if (!force) {
    throw new ForceableError("remote code changed since last sync — pull first (or repeat with --force to overwrite the draft)");
  }
  log.warn("--force: overwriting remote code changes");
}

function draftNote(wf: Workflow | undefined): string {
  const state = publicationState(wf);
  if (!state) return " — draft updated";
  return state === "published"
    ? ' — draft updated; the live version is unchanged (run "publish" to go live)'
    : " — unpublished draft";
}

function recordSync(state: DecanterState, confirmed: Workflow): void {
  state.name = confirmed.name;
  for (const node of confirmed.nodes) {
    if (!isJsCodeNode(node)) continue;
    const nodeState = state.nodes[node.id];
    if (nodeState) {
      nodeState.lastPushedHash = sha256(splitMarker(node.parameters.jsCode).body);
      nodeState.name = node.name;
    }
  }
}

async function collectOps(
  dir: string,
  state: DecanterState,
  remote: Workflow,
  onlyNodeIds: Set<string> | null,
  log: Log,
): Promise<{ ops: McpOperation[]; problems: string[]; flipNotes: string[] }> {
  const byId = new Map(remote.nodes.map((n) => [n.id, n]));
  const ops: McpOperation[] = [];
  const problems: string[] = [];
  const flipNotes: string[] = [];
  const stamp = await buildStamp(dir);
  for (const [nodeId, ns] of Object.entries(state.nodes)) {
    if (onlyNodeIds && !onlyNodeIds.has(nodeId)) continue;
    const node = byId.get(nodeId);
    if (!node) {
      log.warn(`node "${ns.name ?? nodeId}" (${ns.file}) no longer exists remotely — skipped; pull to clean up state`);
      continue;
    }
    if (!isJsCodeNode(node)) {
      log.warn(`node "${node.name}" (${ns.file}) is no longer a JS Code node remotely — skipped; pull to clean up state`);
      continue;
    }
    const { jsCode, hash } = await buildNodeCode(dir, ns.file, log, { quietImportWarnings: true, stamp });
    const remoteSplit = splitMarker(node.parameters.jsCode);
    const remoteHash = sha256(remoteSplit.body);
    if (codeDrift(remoteHash, hash, ns.lastPushedHash)) {
      problems.push(`node "${node.name}": remote code changed since last sync`);
    }
    const built = splitMarker(jsCode);
    const remoteExt = markerExtension(remoteSplit);
    const missingMarker = built.markerHash !== null && remoteSplit.markerHash === null;
    const strayMarker = built.markerHash === null && remoteSplit.markerHash !== null;
    const wrongExtension = built.markerHash !== null && remoteSplit.markerHash !== null && remoteExt !== path.extname(ns.file);
    if (hash === remoteHash && !missingMarker && !strayMarker && !wrongExtension) continue;
    ops.push({ type: "updateNodeParameters", nodeName: node.name, parameters: { jsCode } });
    if (ns.file.endsWith(".js")) {
      if (missingMarker) flipNotes.push(`${node.name}: ${ns.file} now imports — bundled on push, one-way from here (pull no longer overwrites it)`);
      else if (strayMarker && remoteExt === ".js") flipNotes.push(`${node.name}: ${ns.file} has no imports any more — pushed verbatim, two-way again`);
    }
  }
  if (!onlyNodeIds) {
    for (const node of remote.nodes) {
      if (isJsCodeNode(node) && state.nodes[node.id] === undefined) {
        log.info(`remote Code node "${node.name}" isn't tracked locally — pull to extract it`);
      }
    }
  }
  return { ops, problems, flipNotes };
}

export async function pushWorkflow(
  mcp: McpClient,
  root: string,
  id: string,
  { force = false, commitOnPush = false, publish = false }: { force?: boolean; commitOnPush?: boolean; publish?: boolean } = {},
  log: Log,
): Promise<{ dir: string; name: string }> {
  const dir = findWorkflowDir(root, id, log);
  if (!dir) throw new Error(`workflow ${id} not found under ${root} — ${NOT_PULLED_HINT}`);
  assertCompliant(validateWorkflowDir(dir), log, `"${path.basename(dir)}"`);
  const state = readState(dir)!;

  reconcileFileMapFromSnapshot(dir, state);

  const remote = await getWorkflowDetails(mcp, id);
  const { ops, problems, flipNotes } = await collectOps(dir, state, remote, null, log);
  assertNoDrift(problems, force, log);

  let confirmed = remote;
  if (ops.length > 0) {
    await updateWorkflow(mcp, id, ops);
    for (const note of flipNotes) log.info(note);
    confirmed = await getWorkflowDetails(mcp, id);
    verifyRoundTrip(dir, state, confirmed, log);
  }
  recordSync(state, confirmed);
  writeState(dir, state);
  if (ops.length === 0) {
    log.ok(`"${remote.name}" (${id}): code already in sync — nothing to push`);
  } else {
    log.ok(`pushed "${confirmed.name}" (${id}) — ${ops.length} node${ops.length === 1 ? "" : "s"}${draftNote(confirmed)}`);
  }
  if (publish) {
    await publishWorkflowMcp(mcp, id);
    log.ok(publishedNote(confirmed.name, id));
  }
  if (commitOnPush) await commitWorkflowDir(dir, `decanter: pushed "${confirmed.name}" (${id})`, log);
  return { dir, name: confirmed.name };
}

function verifyRoundTrip(dir: string, state: DecanterState, confirmed: Workflow, log: Log): void {
  for (const node of confirmed.nodes) {
    if (!isJsCodeNode(node)) continue;
    const ns = state.nodes[node.id];
    if (!ns) continue;
    const localFile = path.join(dir, ns.file);
    if (!existsSync(localFile)) continue;
    const { body: remoteBody, markerHash } = splitMarker(node.parameters.jsCode);
    if (isManagedSource(localFile)) {
      if (markerHash !== null && sha256(remoteBody) !== markerHash) {
        log.warn(`node "${node.name}": remote code does not match its @ts-n8n marker hash after push — the server normalized it? inspect with \`n8n-decanter diff\``);
      }
      continue;
    }
    if (sha256(readFileSync(localFile, "utf8")) !== sha256(remoteBody)) {
      log.warn(`node "${node.name}": remote code does not match ${ns.file} byte-exactly after push — the server normalized it? inspect with \`n8n-decanter diff\``);
    }
  }
}

export async function pushSingleNode(
  mcp: McpClient,
  dir: string,
  nodeId: string,
  { force = false, commitOnPush = false }: { force?: boolean; commitOnPush?: boolean } = {},
  log: Log,
): Promise<void> {
  const state = readState(dir);
  if (!state) throw new Error(`missing .decanter.json in ${dir} — pull first`);
  const nodeState = state.nodes[nodeId];
  if (!nodeState) throw new Error(`node ${nodeId} has no entry in ${dir}/.decanter.json — pull first`);
  const folder = validateWorkflowDir(dir);
  const own = folder.errorsByFile?.[nodeState.file] ?? [];
  assertCompliant({ errors: own, warnings: folder.warnings }, log, nodeState.file);
  for (const other of folder.errors.filter((e) => !own.includes(e))) {
    log.warn(`${other} — not blocking this save; \`push\` and \`preflight\` gate on it`);
  }

  const remote = await getWorkflowDetails(mcp, state.workflowId);
  const node = remote.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`node ${nodeId} no longer exists in remote workflow ${state.workflowId}`);
  const { ops, problems, flipNotes } = await collectOps(dir, state, remote, new Set([nodeId]), log);
  assertNoDrift(problems, force, log);

  let confirmed = remote;
  if (ops.length > 0) {
    await updateWorkflow(mcp, state.workflowId, ops);
    for (const note of flipNotes) log.info(note);
    confirmed = await getWorkflowDetails(mcp, state.workflowId);
    verifyRoundTrip(dir, state, confirmed, log);
  }
  recordSync(state, confirmed);
  writeState(dir, state);
  if (ops.length === 0) {
    log.info(`node "${node.name}": already in sync — nothing to push`);
  } else {
    log.ok(`pushed node "${node.name}" -> workflow "${confirmed.name}"${draftNote(confirmed)}`);
  }
  if (commitOnPush) {
    await commitWorkflowDir(dir, `decanter: pushed "${confirmed.name}" / node "${node.name}" (${state.workflowId})`, log);
  }
}
