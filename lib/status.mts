import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { localBody } from "./compile.mts";
import { readState, reconcileFileMapFromSnapshot } from "./state.mts";
import type { Log, Workflow } from "./types.mts";
import { isJsCodeNode, sha256, splitMarker, workflowStructureHash } from "./util.mts";

export type NodeSyncState =
  | "in-sync"
  | "push-pending"
  | "changed-remotely"
  | "conflict"
  | "local-missing"
  | "unknown-locally";

export interface NodeSync {
  id: string;
  name: string;
  file?: string;
  state: NodeSyncState;
  remoteBody?: string;
  localBody?: string | null;
  warnings?: string[];
}

export interface DeletedNode {
  id: string;
  file: string;
}

export type SnapshotState = "current" | "stale" | "unreadable" | "absent";

export interface SyncFacts {
  nodes: NodeSync[];
  deleted: DeletedNode[];
  snapshot: SnapshotState;
}

export async function computeSyncFacts(remote: Workflow, dir: string): Promise<SyncFacts> {
  const state = readState(dir)!;
  reconcileFileMapFromSnapshot(dir, state);
  const nodes: NodeSync[] = [];
  const deleted: DeletedNode[] = [];

  let snapshot: SnapshotState = "absent";
  const wfFile = path.join(dir, "workflow.json");
  if (existsSync(wfFile)) {
    try {
      const localStruct = workflowStructureHash(JSON.parse(readFileSync(wfFile, "utf8")) as Workflow);
      snapshot = localStruct !== workflowStructureHash(remote) ? "stale" : "current";
    } catch {
      snapshot = "unreadable";
    }
  }

  for (const node of remote.nodes) {
    if (!isJsCodeNode(node)) continue;
    const nodeState = state.nodes[node.id];
    if (!nodeState) {
      nodes.push({ id: node.id, name: node.name, state: "unknown-locally" });
      continue;
    }
    const remoteBody = splitMarker(node.parameters.jsCode).body;
    const remoteHash = sha256(remoteBody);
    const warnings: string[] = [];
    const capture: Log = { info() {}, ok() {}, warn: (m) => warnings.push(m), error() {} };
    const body = await localBody(dir, nodeState.file, capture);
    const local = body === null ? null : sha256(body);
    const last = nodeState.lastPushedHash;
    let s: NodeSyncState;
    if (local === null) s = "local-missing";
    else if (local === remoteHash) s = "in-sync";
    else if (last === undefined || remoteHash === last) s = "push-pending";
    else if (local === last) s = "changed-remotely";
    else s = "conflict";
    nodes.push({ id: node.id, name: node.name, file: nodeState.file, state: s, remoteBody, localBody: body, warnings: warnings.length > 0 ? warnings : undefined });
  }

  for (const [nodeId, nodeState] of Object.entries(state.nodes)) {
    if (!remote.nodes.some((n) => n.id === nodeId)) {
      deleted.push({ id: nodeId, file: nodeState.file });
    }
  }

  return { nodes, deleted, snapshot };
}
