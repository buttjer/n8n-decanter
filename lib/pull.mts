import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isManagedSource, localBody } from "./compile.mts";
import { type CommitResult, commitWorkflowDir } from "./git.mts";
import { getWorkflowDetails, type McpClient } from "./mcp.mts";
import { findWorkflowDir, readState, reconcileFileMapFromSnapshot, renameNodeFilePair, writeState } from "./state.mts";
import type { DecanterState, Log, NodeState, Workflow, WorkflowNode } from "./types.mts";
import {
  CODE_DIR,
  FILE_PLACEHOLDER_PREFIX,
  isJsCodeNode,
  kebabCase,
  markerExtension,
  sha256,
  splitMarker,
  stableWorkflowJson,
} from "./util.mts";

function writeIfChanged(file: string, content: string): boolean {
  if (existsSync(file) && readFileSync(file, "utf8") === content) return false;
  writeFileSync(file, content);
  return true;
}

function ensureWorkflowDir(root: string, wf: Workflow, log: Log): { dir: string } {
  const existing = findWorkflowDir(root, wf.id, log);
  if (existing) return { dir: existing };
  const wanted = kebabCase(wf.name);
  let slug = wanted;
  if (existsSync(path.join(root, slug))) {
    slug = `${wanted}-${wf.id.slice(0, 8)}`;
    log.warn(`folder "${wanted}/" already taken — using "${slug}/" for "${wf.name}" (${wf.id})`);
  }
  const dir = path.join(root, slug);
  mkdirSync(dir, { recursive: true });
  return { dir };
}

function resolveNodeFile(dir: string, nodeState: Partial<NodeState>, node: WorkflowNode, ext: string, usedNames: Set<string>, log: Log): { file: string; base: string } {
  let base = kebabCase(node.name);
  if (usedNames.has(base)) base = `${base}-${node.id.slice(0, 8)}`;
  usedNames.add(base);
  const wanted = `${CODE_DIR}/${base}${ext}`;
  mkdirSync(path.join(dir, CODE_DIR), { recursive: true });
  const current = nodeState.file;
  if (current && current !== wanted) renameNodeFilePair(dir, current, base, ext, log);
  return { file: wanted, base };
}

export async function pullWorkflow(mcp: McpClient, root: string, id: string, { commitOnPull = false }: { commitOnPull?: boolean } = {}, log: Log): Promise<{ dir: string; name: string; clobbered: string[] }> {
  const clobbered: string[] = [];
  const wf = await getWorkflowDetails(mcp, id);
  const { dir } = ensureWorkflowDir(root, wf, log);
  const state: DecanterState = readState(dir) ?? { workflowId: wf.id, nodes: {} };
  state.workflowId = wf.id;
  state.name = wf.name;
  state.nodes ??= {};
  delete (state as unknown as Record<string, unknown>).lastPulledWorkflowHash;
  reconcileFileMapFromSnapshot(dir, state);

  const snapshot: CommitResult | "skipped" = commitOnPull
    ? await commitWorkflowDir(dir, `decanter: snapshot before pull (${id})`, log)
    : "skipped";
  const recoverable = snapshot === "committed" || snapshot === "clean";

  const usedNames = new Set<string>();
  const placeholders = new Map<string, string>();

  for (const node of wf.nodes) {
    if (!isJsCodeNode(node)) continue;
    const nodeState: Partial<NodeState> = state.nodes[node.id] ?? {};
    const remote = node.parameters.jsCode;
    const split = splitMarker(remote);
    const { body: remoteBody, markerHash } = split;
    const remoteHash = sha256(remoteBody);
    const managed = markerHash !== null;

    const tracked = nodeState.file;
    const trackedExt = tracked && (tracked.endsWith(".js") || tracked.endsWith(".ts")) && existsSync(path.join(dir, tracked)) ? path.extname(tracked) : null;
    const ext = managed ? (trackedExt ?? markerExtension(split) ?? ".ts") : ".js";
    const { file, base } = resolveNodeFile(dir, nodeState, node, ext, usedNames, log);
    const filePath = path.join(dir, file);

    if (managed) {
      const local = await localBody(dir, file, log);
      if (local === null) {
        log.warn(`${wf.name} / ${node.name}: managed on remote but no local ${file} — pull cannot reconstruct the source; add the file (its compiled code stays on the n8n draft, see \`n8n-decanter diff\`) before pushing`);
      } else {
        const localHash = sha256(local);
        if (localHash === remoteHash) {
        } else if (localHash === nodeState.lastPushedHash) {
          log.warn(`${wf.name} / ${node.name}: edited in the n8n UI since last push — remote edits are not merged into ${file} (inspect with \`n8n-decanter diff\`, port manually); the next push overwrites them`);
        } else if (nodeState.lastPushedHash === undefined || remoteHash === nodeState.lastPushedHash) {
          log.info(`${node.name}: local ${file} modified, not yet pushed`);
        } else {
          log.warn(`${wf.name} / ${node.name}: CONFLICT — both ${file} and the remote code changed since last sync; inspect with \`n8n-decanter diff\` and reconcile before pushing`);
        }
      }
    } else if (existsSync(filePath) && isManagedSource(filePath)) {
      log.warn(`${wf.name} / ${node.name}: local ${file} imports shared code but the remote code is not a decanter bundle — keeping your source; the next push overwrites the remote code`);
      placeholders.set(node.id, file);
      state.nodes[node.id] = { ...nodeState, file, lastPushedHash: remoteHash, name: node.name };
      continue;
    } else if (nodeState.file?.endsWith(".ts") || existsSync(path.join(dir, CODE_DIR, base + ".ts"))) {
      const tsFile = nodeState.file?.endsWith(".ts") ? nodeState.file : `${CODE_DIR}/${base}.ts`;
      log.warn(`${wf.name} / ${node.name}: local ${tsFile} exists but remote code has no @ts-n8n marker (not pushed from TS yet?) — keeping your .ts; the next push overwrites the remote code`);
      placeholders.set(node.id, tsFile);
      state.nodes[node.id] = { ...nodeState, file: tsFile, lastPushedHash: remoteHash, name: node.name };
      continue;
    } else {
      if (existsSync(filePath)) {
        const localHash = sha256(readFileSync(filePath, "utf8"));
        if (localHash !== remoteHash && localHash !== nodeState.lastPushedHash) {
          clobbered.push(file);
          log.warn(
            `${wf.name} / ${node.name}: overwriting unpushed local changes in ${file} with the remote code` +
              (recoverable ? " (recover via git — snapshotted just now)" : " — NOT recoverable: no pre-pull snapshot was committed"),
          );
        }
      }
      if (writeIfChanged(filePath, remoteBody)) log.info(`wrote ${path.basename(dir)}/${file}`);
    }

    placeholders.set(node.id, file);
    state.nodes[node.id] = { ...nodeState, file, lastPushedHash: remoteHash, name: node.name };
  }

  const liveIds = new Set(wf.nodes.map((n) => n.id));
  for (const nodeId of Object.keys(state.nodes)) {
    if (!liveIds.has(nodeId)) {
      log.warn(`node ${nodeId} ("${state.nodes[nodeId].file}") no longer exists remotely — removing from state, delete the file manually if unwanted`);
      delete state.nodes[nodeId];
    }
  }

  const wfOut = structuredClone(wf);
  delete wfOut.activeVersion;
  delete wfOut.activeVersionId;
  delete wfOut.shared;
  delete wfOut.scopes;
  delete wfOut.canExecute;
  for (const node of wfOut.nodes) {
    const file = placeholders.get(node.id);
    if (file) node.parameters.jsCode = FILE_PLACEHOLDER_PREFIX + file;
  }
  if (writeIfChanged(path.join(dir, "workflow.json"), stableWorkflowJson(wfOut))) {
    log.info(`wrote ${path.basename(dir)}/workflow.json`);
  }

  writeState(dir, state);
  if (commitOnPull) {
    await commitWorkflowDir(dir, `decanter: pulled "${wf.name}" (${id})`, log);
  }
  return { dir, name: wf.name, clobbered };
}
