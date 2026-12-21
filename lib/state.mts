import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DecanterState, Log, Workflow } from "./types.mts";
import { CODE_DIR, isJsCodeNode, placeholderFile, sha256 } from "./util.mts";

export const STATE_FILE = ".decanter.json";

export function reconcileFileMapFromSnapshot(dir: string, state: DecanterState): void {
  let snapshot: Workflow;
  try {
    snapshot = JSON.parse(readFileSync(path.join(dir, "workflow.json"), "utf8")) as Workflow;
  } catch {
    return;
  }
  for (const node of snapshot.nodes ?? []) {
    if (!isJsCodeNode(node)) continue;
    const file = placeholderFile(node);
    if (file !== null && state.nodes[node.id] !== undefined) state.nodes[node.id].file = file;
  }
}

export function nodeFileContextDir(filePath: string, marker: string = STATE_FILE): string | null {
  let dir = path.dirname(filePath);
  if (!existsSync(path.join(dir, marker)) && path.basename(dir) === CODE_DIR) {
    dir = path.dirname(dir);
  }
  return existsSync(path.join(dir, marker)) ? dir : null;
}

export function renameNodeFilePair(dir: string, current: string, base: string, ext: string, log: Log): string {
  const wanted = `${CODE_DIR}/${base}${ext}`;
  const renames: Array<[string, string]> = [[current.replace(/\.(ts|js)$/, ".remote.js"), `${CODE_DIR}/${base}.remote.js`]];
  if (path.extname(current) === ext) renames.push([current, wanted]);
  for (const [from, to] of renames) {
    const fromPath = path.join(dir, from);
    if (from !== to && existsSync(fromPath) && !existsSync(path.join(dir, to))) {
      renameSync(fromPath, path.join(dir, to));
      log.info(`renamed ${from} -> ${to}`);
    }
  }
  return wanted;
}

export function readState(dir: string): DecanterState | null {
  const file = path.join(dir, STATE_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as DecanterState;
  } catch (err) {
    throw new Error(`corrupt ${STATE_FILE} (${(err as Error).message})`);
  }
}

export function writeState(dir: string, state: DecanterState): void {
  writeFileSync(path.join(dir, STATE_FILE), JSON.stringify(state, null, 2) + "\n");
}

export function dirtyJsFiles(dir: string): string[] {
  const state = readState(dir);
  if (!state) return [];
  const dirty: string[] = [];
  for (const ns of Object.values(state.nodes)) {
    if (!ns.file.endsWith(".js") || ns.lastPushedHash === undefined) continue;
    const filePath = path.join(dir, ns.file);
    if (!existsSync(filePath)) continue;
    if (sha256(readFileSync(filePath, "utf8")) !== ns.lastPushedHash) dirty.push(ns.file);
  }
  return dirty;
}

export function listWorkflowDirs(root: string): string[] {
  const found: string[] = [];
  if (!existsSync(root)) return found;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((e) => e.isFile() && e.name === STATE_FILE)) {
      found.push(dir);
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name !== "node_modules") stack.push(path.join(dir, e.name));
    }
  }
  return found.sort();
}

export interface WorkflowRef {
  id: string;
  dir: string;
  name: string;
  names: string[];
  syncedAt: number;
}

export function listWorkflowRefs(root: string, log?: Log): WorkflowRef[] {
  const refs: WorkflowRef[] = [];
  for (const dir of listWorkflowDirs(root)) {
    let state: DecanterState | null;
    try {
      state = readState(dir);
    } catch (err) {
      log?.warn(`${dir}: ${(err as Error).message} — skipping this folder`);
      continue;
    }
    if (!state) continue;
    const folderName = path.basename(dir);
    let wfName = state.name;
    if (wfName === undefined) {
      try {
        wfName = (JSON.parse(readFileSync(path.join(dir, "workflow.json"), "utf8")) as { name?: string }).name;
      } catch {
      }
    }
    const names = [...new Set([wfName, folderName].filter((n): n is string => typeof n === "string" && n !== ""))];
    let syncedAt = 0;
    try {
      syncedAt = statSync(path.join(dir, STATE_FILE)).mtimeMs;
    } catch {
    }
    refs.push({ id: state.workflowId, dir, name: wfName ?? folderName, names, syncedAt });
  }
  return refs;
}

export function matchWorkflowRef<T extends { id: string; names: string[] }>(candidates: T[], ref: string): T | null {
  const byId = candidates.find((c) => c.id === ref);
  if (byId) return byId;
  const lc = ref.toLowerCase();
  for (const tier of [
    candidates.filter((c) => c.names.some((n) => n.toLowerCase() === lc)),
    candidates.filter((c) => c.names.some((n) => n.toLowerCase().startsWith(lc))),
  ]) {
    if (tier.length === 1) return tier[0];
    if (tier.length > 1) {
      throw new Error(`ambiguous workflow "${ref}" — matches ${tier.map((c) => `"${c.names[0]}" (${c.id})`).join(", ")}`);
    }
  }
  return null;
}

export function looksLikeWorkflowId(ref: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(ref);
}

export function findWorkflowDir(root: string, workflowId: string, log?: Log): string | null {
  for (const dir of listWorkflowDirs(root)) {
    try {
      if (readState(dir)?.workflowId === workflowId) return dir;
    } catch (err) {
      log?.warn(`${dir}: ${(err as Error).message} — skipping this folder`);
    }
  }
  return null;
}
