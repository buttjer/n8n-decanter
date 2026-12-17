import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { N8nApi } from "./api.mts";
import { NOT_PULLED_HINT } from "./mcp.mts";
import { assertCompliant, buildNodeCode } from "./push.mts";
import { readState } from "./state.mts";
import { style } from "./style.mts";
import type { Log, Workflow, WorkflowNode } from "./types.mts";
import { FILE_PLACEHOLDER_PREFIX, isJsCodeNode, placeholderFile } from "./util.mts";
import { validateWorkflowDir } from "./validate.mts";

export const BACKUPS_DIR = "backups";

const STRIP_FIELDS = ["pinData", "staticData"] as const;

export interface BackupEntry {
  file: string;
  name: string;
  timestamp: string;
  versionId: string;
}

function fsTimestamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
}

export function listBackups(dir: string): BackupEntry[] {
  const backupsDir = path.join(dir, BACKUPS_DIR);
  if (!existsSync(backupsDir)) return [];
  return readdirSync(backupsDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((name) => {
      const stem = name.replace(/\.json$/, "");
      const dot = stem.lastIndexOf(".");
      return {
        file: path.join(backupsDir, name),
        name,
        timestamp: dot > 0 ? stem.slice(0, dot) : stem,
        versionId: dot > 0 ? stem.slice(dot + 1) : "",
      };
    });
}

function nodeCount(entry: BackupEntry): number {
  try {
    return (JSON.parse(readFileSync(entry.file, "utf8")) as Workflow).nodes?.length ?? 0;
  } catch {
    return 0;
  }
}

function credentialHints(nodes: WorkflowNode[]): string[] {
  const hints: string[] = [];
  for (const node of nodes) {
    const creds = (node as { credentials?: Record<string, { id?: string; name?: string }> }).credentials;
    if (creds === undefined || typeof creds !== "object") continue;
    for (const [type, ref] of Object.entries(creds)) {
      hints.push(`  node "${node.name}": credential ${type}${ref?.name ? ` "${ref.name}"` : ""}${ref?.id ? ` (source id ${ref.id})` : ""}`);
    }
  }
  return hints;
}

export async function backupCreate(
  api: N8nApi,
  dir: string,
  { limit = 20, now = new Date() }: { limit?: number; now?: Date } = {},
  log: Log,
): Promise<{ file: string | null; skipped: boolean }> {
  const state = readState(dir);
  if (!state) throw new Error(`missing .decanter.json in ${path.basename(dir)} — ${NOT_PULLED_HINT}`);
  const wf = await api.getWorkflow(state.workflowId);

  const backups = listBackups(dir);
  const latest = backups.at(-1);
  const latestVersionId = latest ? (JSON.parse(readFileSync(latest.file, "utf8")) as Workflow).versionId : undefined;
  if (wf.versionId !== undefined && wf.versionId === latestVersionId) {
    log.info(`"${wf.name}": versionId ${wf.versionId.slice(0, 8)} already backed up (${latest?.name}) — nothing to do`);
    return { file: null, skipped: true };
  }

  const out = structuredClone(wf) as Workflow;
  for (const field of STRIP_FIELDS) delete (out as Record<string, unknown>)[field];
  for (const node of out.nodes) {
    if (!isJsCodeNode(node)) continue;
    const file = state.nodes[node.id]?.file;
    if (file !== undefined) node.parameters.jsCode = FILE_PLACEHOLDER_PREFIX + file;
    else log.warn(`node "${node.name}" isn't tracked locally — its code stays inline in the backup; run \`pull\` to extract it first`);
  }

  const short = wf.versionId?.slice(0, 8) ?? "nover";
  const fileName = `${fsTimestamp(now)}.${short}.json`;
  const backupsDir = path.join(dir, BACKUPS_DIR);
  mkdirSync(backupsDir, { recursive: true });
  const file = path.join(backupsDir, fileName);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  log.ok(`backed up "${wf.name}" -> ${path.join(BACKUPS_DIR, fileName)} (versionId ${short})`);

  if (limit > 0) {
    const all = listBackups(dir);
    const excess = all.length - limit;
    for (let i = 0; i < excess; i++) {
      rmSync(all[i].file);
      log.info(`pruned old backup ${all[i].name} (backupLimit ${limit})`);
    }
  }

  log.warn("this backup is a FULL export — it carries credential refs and any secrets embedded in node parameters; it is NOT auto-committed, review it before `git add`");
  return { file, skipped: false };
}

async function assembleForRestore(dir: string, backup: Workflow, log: Log): Promise<{ body: Record<string, unknown>; nodes: WorkflowNode[] }> {
  assertCompliant(validateWorkflowDir(dir), log, `"${path.basename(dir)}"`);
  const nodes = structuredClone(backup.nodes);
  for (const node of nodes) {
    if (!isJsCodeNode(node)) continue;
    const file = placeholderFile(node);
    if (file === null) continue;
    try {
      const { jsCode } = await buildNodeCode(dir, file, log, { quietImportWarnings: true });
      node.parameters.jsCode = jsCode;
    } catch {
      throw new Error(`backup references ${file}, which is missing from ${path.basename(dir)}/ — restore from a folder/commit matching the backup, or \`pull\` to recreate it`);
    }
  }
  // Allowlist the create body to what n8n's public POST /workflows accepts —
  // node ids + credential refs ride inside `nodes` (spike-verified preserved).
  // `id`/`versionId`/`active`/timestamps are server-owned; `description`/`tags`
  // aren't in the create schema (surfaced as hints instead), `pinData`/
  // `staticData` were stripped at capture.
  const body: Record<string, unknown> = {
    name: backup.name,
    nodes,
    connections: backup.connections ?? {},
    settings: backup.settings ?? {},
  };
  return { body, nodes };
}

export async function backupRestore(
  api: N8nApi,
  dir: string,
  { host, ref, interactive = false }: { host: string; ref?: string; interactive?: boolean },
  log: Log,
): Promise<{ id: string } | null> {
  const backups = listBackups(dir);
  if (backups.length === 0) throw new Error(`no backups in ${path.basename(dir)}/${BACKUPS_DIR}/ — run \`backup create\` first`);

  const selected = await selectBackup(backups, { ref, interactive }, log);
  if (selected === null) return null;

  const backup = JSON.parse(readFileSync(selected.file, "utf8")) as Workflow;
  const { body, nodes } = await assembleForRestore(dir, backup, log);

  const created = await api.createWorkflow(body);
  log.ok(`restored "${backup.name}" from ${selected.name} -> new workflow ${created.id} (unpublished)`);

  const hints = credentialHints(nodes);
  if (hints.length > 0) {
    log.info("credential refs point at the SOURCE instance — recreate/rebind them on the target:");
    for (const h of hints) log.info(style.dim(h));
  }
  if (typeof backup.description === "string" && backup.description.trim() !== "") {
    log.info(style.dim(`  description: ${backup.description}`));
  }
  const editorUrl = `${host.replace(/\/+$/, "")}/workflow/${created.id}`;
  log.info(`open it in n8n: ${style.link(editorUrl, editorUrl)}`);
  log.info(style.dim("it landed unpublished — review, rebind credentials, then publish to go live"));
  return { id: created.id };
}

function matchesBackupRef(b: BackupEntry, ref: string): boolean {
  if (b.timestamp === ref || b.name.startsWith(ref)) return true;
  if (b.versionId === ref || ref.startsWith(b.versionId)) return true;
  try {
    return (JSON.parse(readFileSync(b.file, "utf8")) as Workflow).versionId === ref;
  } catch {
    return false;
  }
}

async function selectBackup(
  backups: BackupEntry[],
  { ref, interactive }: { ref?: string; interactive: boolean },
  log: Log,
): Promise<BackupEntry | null> {
  if (ref !== undefined) {
    const hit = backups.find((b) => matchesBackupRef(b, ref));
    if (!hit) throw new Error(`no backup matching "${ref}" in ${BACKUPS_DIR}/ — pass a timestamp or versionId from \`backup list\``);
    return hit;
  }
  const latest = backups.at(-1)!;
  if (!interactive || backups.length === 1) return latest;
  return promptBackup(backups, latest, log);
}

async function promptBackup(backups: BackupEntry[], latest: BackupEntry, log: Log): Promise<BackupEntry | null> {
  log.info("choose a backup to restore (newest last):");
  backups.forEach((b, i) => {
    const marker = b === latest ? style.dim(" (latest, default)") : "";
    log.info(`  ${style.bold(String(i + 1))}. ${b.timestamp}  ${style.dim(b.versionId)}  ${nodeCount(b)} nodes${marker}`);
  });
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await new Promise<string>((resolve) => rl.question(`number [Enter for ${backups.length}]: `, resolve))).trim();
    if (answer === "") return latest;
    const n = Number(answer);
    if (!Number.isInteger(n) || n < 1 || n > backups.length) {
      log.warn(`"${answer}" isn't a listed number — aborting`);
      return null;
    }
    return backups[n - 1];
  } finally {
    rl.close();
  }
}

export function backupList(dir: string, log: Log, { json = false }: { json?: boolean } = {}): void {
  const backups = listBackups(dir);
  if (json) {
    console.log(JSON.stringify(backups.map((b) => ({ file: b.name, timestamp: b.timestamp, versionId: b.versionId, nodes: nodeCount(b) })), null, 2));
    return;
  }
  if (backups.length === 0) {
    log.info(`no backups in ${path.basename(dir)}/${BACKUPS_DIR}/ — run \`backup create\``);
    return;
  }
  for (const b of backups) {
    log.info(`${style.bold(b.timestamp)}  ${style.dim(b.versionId)}  ${nodeCount(b)} nodes  ${style.dim(b.name)}`);
  }
}
