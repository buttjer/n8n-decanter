import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { N8nApi } from "./api.mts";
import type { DataTable, DataTableColumn, DataTableRow, Log } from "./types.mts";
import { kebabCase } from "./util.mts";

export const DATA_TABLES_DIR = "data-tables";
export const DEFAULT_ROW_LIMIT = 100;

export function dataTableSlug(id: string | number, name: string): string {
  const safeId = String(id).replace(/[^A-Za-z0-9]+/g, "") || "id";
  return `${kebabCase(name)}-${safeId}`;
}

export interface FetchDataTablesOptions {
  tableRefs?: string[];
  limit?: number;
  filter?: string;
  search?: string;
  sortBy?: string;
  all?: boolean;
}

function resolveRef<T extends { id: string; name: string; folder: string }>(ref: string, candidates: T[]): T[] {
  const lc = ref.toLowerCase();
  const precise = candidates.filter(
    (c) => c.id === ref || c.name.toLowerCase() === lc || c.folder.toLowerCase() === lc,
  );
  if (precise.length > 0) return precise;
  return candidates.filter((c) => kebabCase(c.name) === kebabCase(ref));
}

function serverCandidates(tables: DataTable[]): { id: string; name: string; folder: string }[] {
  return tables.map((t) => ({ id: String(t.id), name: t.name, folder: dataTableSlug(t.id, t.name) }));
}

function selectTables(
  tables: DataTable[],
  tableRefs: string[],
): { selected: DataTable[]; missedRefs: string[] } {
  if (tableRefs.length === 0) return { selected: tables, missedRefs: [] };
  const candidates = serverCandidates(tables);
  const picked = new Map<string, DataTable>();
  const missedRefs: string[] = [];
  for (const ref of tableRefs) {
    const hits = resolveRef(ref, candidates).map((c) => tables.find((t) => String(t.id) === c.id)!);
    if (hits.length === 0) {
      missedRefs.push(ref);
      continue;
    }
    for (const t of hits) picked.set(String(t.id), t);
  }
  return { selected: [...picked.values()], missedRefs };
}

function missError(ref: string, tables: DataTable[]): Error {
  const known = tables.map((t) => `"${t.name}" (${t.id})`).join(", ");
  return new Error(`no data table matches "${ref}"${known ? ` — tables: ${known}` : " — no data tables on the server"}`);
}

interface LocalCandidate {
  id: string;
  name: string;
  folder: string;
  dir: string;
  hasMeta: boolean;
}

function localCandidates(outRoot: string): LocalCandidate[] {
  if (!existsSync(outRoot)) return [];
  const out: LocalCandidate[] = [];
  for (const entry of readdirSync(outRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(outRoot, entry.name);
    const metaPath = path.join(dir, "meta.json");
    let id = entry.name;
    let name = entry.name;
    let hasMeta = false;
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, "utf8"));
        if (meta && typeof meta.name === "string") {
          id = String(meta.id);
          name = meta.name;
          hasMeta = true;
        }
      } catch {
      }
    }
    out.push({ id, name, folder: entry.name, dir, hasMeta });
  }
  return out;
}

const labelFor = (t: { name: string; id: string | number } | undefined, fallbackFolder: string): string =>
  t ? `"${t.name}" (${t.id})` : fallbackFolder;

function staleDir(dir: string): boolean {
  const rowsPath = path.join(dir, "rows.json");
  if (!existsSync(rowsPath)) return false;
  renameSync(rowsPath, path.join(dir, "rows.stale.json"));
  return true;
}

interface NotRefreshedTarget {
  label: string;
  dir: string;
}

function printFailureReport(log: Log, refreshedLabels: string[], targets: NotRefreshedTarget[]): void {
  if (refreshedLabels.length > 0) log.info(`refreshed: ${refreshedLabels.join(", ")}`);
  const notRefreshedLabels = targets.map((t) => t.label);
  if (notRefreshedLabels.length > 0) log.info(`not refreshed: ${notRefreshedLabels.join(", ")}`);
  const moved = targets.filter((t) => staleDir(t.dir)).map((t) => path.basename(t.dir));
  if (moved.length > 0) log.warn(`moved rows.json to rows.stale.json in: ${moved.join(", ")}`);
}

function reportUntouched(outRoot: string, writtenFolders: Set<string>, log: Log): void {
  const untouched = localCandidates(outRoot).filter((c) => !writtenFolders.has(c.folder));
  if (untouched.length === 0) return;
  const part = (c: LocalCandidate): string => {
    let fetchedAt: string | undefined;
    if (c.hasMeta && existsSync(path.join(c.dir, "meta.json"))) {
      try {
        const m = JSON.parse(readFileSync(path.join(c.dir, "meta.json"), "utf8")) as { fetchedAt?: unknown };
        if (typeof m.fetchedAt === "string") fetchedAt = m.fetchedAt;
      } catch {
      }
    }
    if (fetchedAt === undefined) return `${c.folder} (no meta.json)`;
    const stale = existsSync(path.join(c.dir, "rows.stale.json")) && !existsSync(path.join(c.dir, "rows.json"));
    return `${c.folder} (${stale ? "stale, " : ""}fetched ${fetchedAt})`;
  };
  log.info(`not refreshed by this run: ${untouched.map(part).join(", ")}`);
}

function filterSummary(opts: FetchDataTablesOptions): string {
  const parts: string[] = [];
  if (opts.filter !== undefined) parts.push(`filter ${opts.filter}`);
  if (opts.search !== undefined) parts.push(`search "${opts.search}"`);
  if (opts.sortBy !== undefined) parts.push(`sort ${opts.sortBy}`);
  return parts.length > 0 ? ` [${parts.join(", ")}]` : "";
}

export async function fetchDataTables(
  api: N8nApi,
  configDir: string,
  opts: FetchDataTablesOptions,
  log: Log,
): Promise<void> {
  const outRoot = path.join(configDir, DATA_TABLES_DIR);
  const refs = opts.tableRefs ?? [];
  const rel = (p: string) => path.relative(process.cwd(), p);

  let tables: DataTable[];
  try {
    tables = await api.listDataTables();
  } catch (err) {
    const locals = localCandidates(outRoot);
    const targets = (refs.length === 0 ? locals : dedupeByDir(refs.flatMap((ref) => resolveRef(ref, locals))))
      .map((c): NotRefreshedTarget => ({ label: labelFor(c.hasMeta ? c : undefined, c.folder), dir: c.dir }));
    printFailureReport(log, [], targets);
    const msg = (err as Error).message;
    if (/\b404\b/.test(msg)) {
      throw new Error(`the n8n data-tables API is not available (404) — data tables need n8n ≥ 2.x; a full-access key still works if your instance predates them\n${msg}`);
    }
    throw err;
  }

  const { selected, missedRefs } = selectTables(tables, refs);
  if (missedRefs.length > 0) {
    const locals = localCandidates(outRoot);
    const serverTargets = selected.map((t): NotRefreshedTarget => ({
      label: labelFor(t, ""),
      dir: path.join(outRoot, dataTableSlug(t.id, t.name)),
    }));
    const localTargets = dedupeByDir(missedRefs.flatMap((ref) => resolveRef(ref, locals))).map(
      (c): NotRefreshedTarget => ({ label: labelFor(c.hasMeta ? c : undefined, c.folder), dir: c.dir }),
    );
    printFailureReport(log, [], [...serverTargets, ...localTargets]);
    throw missError(missedRefs[0], tables);
  }

  if (selected.length === 0) {
    log.info("no data tables on the server");
    reportUntouched(outRoot, new Set(), log);
    return;
  }

  const filterDesc = filterSummary(opts);
  let rootReady = existsSync(outRoot);
  const refreshedLabels: string[] = [];

  for (let i = 0; i < selected.length; i++) {
    const table = selected[i];
    const dir = path.join(outRoot, dataTableSlug(table.id, table.name));
    try {
      const columns: DataTableColumn[] = await api.getDataTableColumns(String(table.id));

      const rows: DataTableRow[] = [];
      let cursor: string | undefined;
      do {
        const page = await api.getDataTableRows(String(table.id), {
          limit: opts.limit ?? DEFAULT_ROW_LIMIT,
          cursor,
          filter: opts.filter,
          search: opts.search,
          sortBy: opts.sortBy,
        });
        rows.push(...page.data);
        cursor = opts.all ? (page.nextCursor ?? undefined) : undefined;
      } while (cursor !== undefined);

      if (!rootReady) {
        mkdirSync(outRoot, { recursive: true });
        rootReady = true;
      }
      writeFileSync(path.join(outRoot, ".gitignore"), "*\n");
      mkdirSync(dir, { recursive: true });

      const meta = {
        id: table.id,
        name: table.name,
        projectId: table.projectId ?? null,
        fetchedAt: new Date().toISOString(),
        rowCount: rows.length,
        filter: opts.filter ?? null,
        search: opts.search ?? null,
        sortBy: opts.sortBy ?? null,
        limit: opts.limit ?? DEFAULT_ROW_LIMIT,
        all: Boolean(opts.all),
      };
      writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
      writeFileSync(path.join(dir, "columns.json"), JSON.stringify(columns, null, 2) + "\n");
      writeFileSync(path.join(dir, "rows.json"), JSON.stringify(rows, null, 2) + "\n");
      const stalePath = path.join(dir, "rows.stale.json");
      if (existsSync(stalePath)) rmSync(stalePath);
      refreshedLabels.push(labelFor(table, ""));
      log.info(`wrote ${rel(dir)}/{meta,columns,rows}.json (${columns.length} column${columns.length === 1 ? "" : "s"}, ${rows.length} row${rows.length === 1 ? "" : "s"})`);
    } catch (err) {
      const notRefreshed = selected.slice(i).map((t): NotRefreshedTarget => ({
        label: labelFor(t, ""),
        dir: path.join(outRoot, dataTableSlug(t.id, t.name)),
      }));
      printFailureReport(log, refreshedLabels, notRefreshed);
      throw err;
    }
  }

  const writtenFolders = new Set(selected.map((t) => dataTableSlug(t.id, t.name)));
  reportUntouched(outRoot, writtenFolders, log);
  log.ok(`${selected.length} data table${selected.length === 1 ? "" : "s"}${filterDesc} -> ${rel(outRoot)} (gitignored — temp data, "data-tables clean" removes it)`);
}

function dedupeByDir<T extends { dir: string }>(items: T[]): T[] {
  const byDir = new Map<string, T>();
  for (const item of items) if (!byDir.has(item.dir)) byDir.set(item.dir, item);
  return [...byDir.values()];
}

export function cleanDataTables(configDir: string, log: Log): void {
  const outRoot = path.join(configDir, DATA_TABLES_DIR);
  if (!existsSync(outRoot)) {
    log.info("no data-tables/ dir to clean");
    return;
  }
  rmSync(outRoot, { recursive: true, force: true });
  log.ok(`removed ${path.relative(process.cwd(), outRoot)}`);
}
