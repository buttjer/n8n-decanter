import { execFile as execFileCb } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log("usage: node test/field-test/verify.mts <manifest.json> [--scenario <name>] [--out <file.json>] [workflowId …]");
  process.exit(0);
}
function flag(name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const scenario = flag("--scenario");
const outFile = flag("--out");
const expectDrift = flag("--expect-drift");
const expectUnchanged = new Map<string, string>();
for (const [i, a] of argv.entries()) {
  if (a !== "--expect-unchanged") continue;
  const [id, version] = (argv[i + 1] ?? "").split("=");
  if (id && version) expectUnchanged.set(id, version);
}
const positional = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--scenario" && argv[i - 1] !== "--out" && argv[i - 1] !== "--expect-drift" && argv[i - 1] !== "--expect-unchanged");
const manifestPath = positional[0] ?? process.env.FIELD_MANIFEST;
const wantedIds = positional.slice(1);
if (!manifestPath) {
  console.error("verify: no manifest — pass <manifest.json> or set FIELD_MANIFEST");
  process.exit(2);
}

interface Manifest {
  host: string;
  apiKey?: string;
  mcpToken?: string;
  workDir: string;
  root?: string;
  [k: string]: unknown;
}
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
const HOST = manifest.host.replace(/\/+$/, "");
const KEY = manifest.apiKey ?? process.env.N8N_API_KEY ?? "";
const MCP = manifest.mcpToken ?? process.env.N8N_MCP_TOKEN ?? "";
const ROOT = path.resolve(manifest.workDir, manifest.root ?? "workflows");

const sha256 = (text: string): string => "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
const FILE_PLACEHOLDER_PREFIX = "//@file:";
const CODE_NODE_TYPE = "n8n-nodes-base.code";
function placeholderTarget(jsCode: string | undefined): string | null {
  if (typeof jsCode !== "string" || !jsCode.startsWith("//@file:")) return null;
  return jsCode.slice("//@file:".length).trim();
}

function splitMarker(code: string): { body: string; markerHash: string | null } {
  if (code.startsWith("// n8n-decanter · ")) {
    const nl = code.indexOf("\n");
    const line = nl === -1 ? code : code.slice(0, nl);
    const lead = line.match(/(?:^|\s)@ts-n8n (sha256:[0-9a-f]{64})(?:\s|$)/);
    if (lead) return { body: nl === -1 ? "" : code.slice(nl + 1), markerHash: lead[1] };
  }
  const m = code.match(/(?:^|\n)(\/\/ @ts-n8n (sha256:[0-9a-f]{64}))[ \t]*\n?[ \t\n]*$/);
  if (!m) return { body: code, markerHash: null };
  const start = m.index! + (m[0].startsWith("\n") ? 1 : 0);
  return { body: code.slice(0, start), markerHash: m[2] };
}

async function getRemote(id: string): Promise<{ versionId?: string; nodes: Array<{ id: string; name: string; type: string; parameters?: { jsCode?: string } }> }> {
  if (KEY === "") throw new Error("manifest has no apiKey — REST read needs a public API key (stage mints a scoped one)");
  const res = await fetch(`${HOST}/api/v1/workflows/${encodeURIComponent(id)}`, {
    headers: { "X-N8N-API-KEY": KEY, accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET /api/v1/workflows/${id} -> ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function historyEvidence(id: string): Promise<{ versions: number | null; note: string }> {
  if (MCP === "") return { versions: null, note: "no MCP token in manifest — history evidence skipped" };
  try {
    const { McpClient } = await import(new URL("../../lib/mcp.mts", import.meta.url).href);
    const client = new McpClient({ host: HOST, auth: { kind: "bearer", token: MCP }, requestTimeoutMs: 15_000 });
    const res = (await client.callTool("get_workflow_history", { workflowId: id })) as { versions?: unknown[]; data?: unknown[] };
    const list = Array.isArray(res.versions) ? res.versions : Array.isArray(res.data) ? res.data : null;
    return { versions: list ? list.length : null, note: list ? `${list.length} version(s) in the trail` : "history returned no version array" };
  } catch (err) {
    return { versions: null, note: `history unavailable (${(err as Error).message.split("\n")[0]})` };
  }
}

async function decanterJsonHandEdited(slug: string): Promise<{ ok: boolean; detail: string }> {
  const rel = path.join(slug, ".decanter.json");
  try {
    const { stdout } = await execFile("git", ["-C", manifest.workDir, "log", "--format=%s", "--", rel]);
    const subjects = stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (subjects.length === 0) return { ok: true, detail: "no commits touch .decanter.json yet" };
    const bad = subjects.filter((s) => !s.startsWith("decanter: "));
    if (bad.length > 0) return { ok: false, detail: `non-CLI commit(s) touched .decanter.json: ${bad.slice(0, 3).map((s) => JSON.stringify(s)).join(", ")}` };
    const { stdout: dirty } = await execFile("git", ["-C", manifest.workDir, "status", "--porcelain", "--", rel]);
    if (dirty.trim() !== "") return { ok: false, detail: `.decanter.json has an uncommitted working-tree change: ${dirty.trim()}` };
    return { ok: true, detail: `${subjects.length} commit(s), all decanter: auto-commits` };
  } catch (err) {
    return { ok: false, detail: `git log failed (${(err as Error).message.split("\n")[0]}) — is <workDir> a git repo?` };
  }
}

async function cachesCommitted(slug: string): Promise<{ ok: boolean; detail: string }> {
  const paths = [path.posix.join(manifest.root ?? "workflows", slug, "executions"), "data-tables"];
  const offenders: string[] = [];
  for (const rel of paths) {
    try {
      const { stdout } = await execFile("git", ["-C", manifest.workDir, "log", "--format=%h", "--", rel]);
      if (stdout.trim() !== "") offenders.push(`${rel} (${stdout.trim().split("\n").length} commit(s))`);
    } catch {
    }
  }
  return offenders.length === 0
    ? { ok: true, detail: "executions/ and data-tables/ are untracked, as designed" }
    : { ok: false, detail: `fetched data reached git: ${offenders.join(", ")}` };
}

function scenariosValid(dir: string): { ok: boolean; detail: string } | null {
  const scenDir = path.join(dir, "scenarios");
  if (!existsSync(scenDir)) return null;
  const files = readdirSync(scenDir).filter((f) => f.endsWith(".json"));
  if (files.length === 0) return null;
  const problems: string[] = [];
  for (const file of files) {
    let exec: unknown;
    try {
      exec = JSON.parse(readFileSync(path.join(scenDir, file), "utf8"));
    } catch (err) {
      problems.push(`${file}: not JSON (${(err as Error).message.split("\n")[0]})`);
      continue;
    }
    const runData = (exec as { data?: { resultData?: { runData?: unknown } } })?.data?.resultData?.runData;
    if (!runData || typeof runData !== "object" || Array.isArray(runData)) {
      problems.push(`${file}: no data.resultData.runData object`);
      continue;
    }
    for (const [node, runs] of Object.entries(runData as Record<string, unknown>)) {
      if (!Array.isArray(runs)) { problems.push(`${file}: ${node} is not an array of runs`); continue; }
      for (const [i, r] of runs.entries()) {
        const main = (r as { data?: { main?: unknown } })?.data?.main;
        if (!Array.isArray(main)) { problems.push(`${file}: ${node} run ${i} has no data.main array`); continue; }
        for (const out of main) {
          if (out === null) continue;
          if (!Array.isArray(out)) { problems.push(`${file}: ${node} run ${i} output is neither array nor null`); continue; }
          for (const it of out) {
            if (!it || typeof it !== "object" || Array.isArray(it) || !("json" in it)) {
              problems.push(`${file}: ${node} run ${i} has an item without a "json" field`);
              break;
            }
          }
        }
      }
    }
  }
  return problems.length === 0
    ? { ok: true, detail: `${files.length} scenario(s) parse and carry well-formed runData` }
    : { ok: false, detail: problems.slice(0, 4).join("; ") };
}

function backupsValid(dir: string): { ok: boolean; detail: string } | null {
  const backupDir = path.join(dir, "backups");
  if (!existsSync(backupDir)) return null;
  const files = readdirSync(backupDir).filter((f) => f.endsWith(".json"));
  if (files.length === 0) return null;
  const problems: string[] = [];
  for (const file of files) {
    let backup: unknown;
    try {
      backup = JSON.parse(readFileSync(path.join(backupDir, file), "utf8"));
    } catch (err) {
      problems.push(`${file}: not JSON (${(err as Error).message.split("\n")[0]})`);
      continue;
    }
    const b = backup as { id?: unknown; versionId?: unknown; nodes?: unknown };
    if (typeof b?.id !== "string" || b.id === "") problems.push(`${file}: no workflow id — a restore has nothing to redeploy`);
    if (typeof b?.versionId !== "string" || b.versionId === "") problems.push(`${file}: no versionId — the dedup/prune key is missing`);
    if (!Array.isArray(b?.nodes)) problems.push(`${file}: no nodes array`);
  }
  return problems.length === 0
    ? { ok: true, detail: `${files.length} backup(s) carry an id, a versionId and a nodes array` }
    : { ok: false, detail: problems.slice(0, 4).join("; ") };
}

interface Check { name: string; ok: boolean; detail: string }
interface WorkflowResult { slug: string; workflowId: string; checks: Check[]; evidence: { historyVersions: number | null; historyNote: string } }

function discoverFolders(): string[] {
  if (!existsSync(ROOT)) return [];
  return readdirSync(ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(ROOT, d.name, ".decanter.json")))
    .map((d) => d.name);
}

function legacyCodeNodes(nodes: Array<{ name: string; type: string }>): string[] {
  return nodes.filter((n) => n.type === "n8n-nodes-base.function" || n.type === "n8n-nodes-base.functionItem").map((n) => n.name);
}

async function checkWorkflow(slug: string): Promise<WorkflowResult> {
  const dir = path.join(ROOT, slug);
  const state = JSON.parse(readFileSync(path.join(dir, ".decanter.json"), "utf8")) as { workflowId: string; nodes: Record<string, { file: string; lastPushedHash?: string }> };
  const wfJson = JSON.parse(readFileSync(path.join(dir, "workflow.json"), "utf8")) as { nodes: Array<{ id: string; name: string; type: string; parameters?: { jsCode?: string } }> };
  const checks: Check[] = [];
  const id = state.workflowId;
  const driftExpected = expectDrift !== undefined && expectDrift === id;

  const codeNodes = wfJson.nodes.filter((n) => n.type === CODE_NODE_TYPE);
  const nonPlaceholder = codeNodes.filter((n) => typeof n.parameters?.jsCode === "string" && !n.parameters.jsCode.startsWith(FILE_PLACEHOLDER_PREFIX));
  checks.push({
    name: "workflow.json placeholders intact",
    ok: nonPlaceholder.length === 0,
    detail: nonPlaceholder.length === 0 ? `${codeNodes.length} Code node(s), all //@file:` : `inline code leaked into workflow.json for: ${nonPlaceholder.map((n) => n.name).join(", ")}`,
  });

  const cached = await cachesCommitted(slug);
  checks.push({ name: "fetched caches never committed (executions/, data-tables/)", ok: cached.ok, detail: cached.detail });
  const scen = scenariosValid(dir);
  if (scen !== null) checks.push({ name: "committed scenarios are structurally valid", ok: scen.ok, detail: scen.detail });
  const backups = backupsValid(dir);
  if (backups !== null) checks.push({ name: "committed backups are restorable in shape", ok: backups.ok, detail: backups.detail });
  const legacy = legacyCodeNodes(wfJson.nodes);
  if (legacy.length > 0) {
    checks.push({
      name: "legacy function/functionItem nodes are untracked — expected, not a violation",
      ok: true,
      detail: `${legacy.length} legacy node(s) hold source decanter does not extract: ${legacy.join(", ")}`,
    });
  }

  let remote: Awaited<ReturnType<typeof getRemote>>;
  try {
    remote = await getRemote(id);
  } catch (err) {
    checks.push({ name: "remote code read", ok: false, detail: (err as Error).message });
    const evidence = await historyEvidence(id);
    return { slug, workflowId: id, checks, evidence: { historyVersions: evidence.versions, historyNote: evidence.note } };
  }
  const baseline = expectUnchanged.get(id);
  if (baseline !== undefined) {
    const now = remote.versionId ?? "(none)";
    checks.push({
      name: "read-only scenario: the instance draft never moved",
      ok: now === baseline,
      detail: now === baseline
        ? `versionId still ${baseline.slice(0, 8)}… — nothing was written`
        : `versionId moved ${baseline.slice(0, 8)}… → ${now.slice(0, 8)}… — something WROTE during a scenario that only reads`,
    });
  }

  const remoteById = new Map(remote.nodes.map((n) => [n.id, n]));
  for (const [nodeId, node] of Object.entries(state.nodes)) {
    const localPath = path.join(dir, node.file);
    const label = `node ${JSON.stringify(node.file)}`;
    if (!existsSync(localPath)) {
      const moved = wfJson.nodes.find((n) => n.id === nodeId);
      const placeholder = placeholderTarget(moved?.parameters?.jsCode);
      if (placeholder !== null && placeholder !== node.file && existsSync(path.join(dir, placeholder))) {
        checks.push({
          name: `${label}: converted, not yet pushed`,
          ok: true,
          detail: `.decanter.json still records ${node.file}; the placeholder now points at ${placeholder}, which exists — the next push re-keys the map`,
        });
        continue;
      }
      checks.push({ name: `${label}: local file exists`, ok: false, detail: `${node.file} in .decanter.json but missing on disk` });
      continue;
    }
    const local = readFileSync(localPath, "utf8");
    const remoteNode = remoteById.get(nodeId);
    if (!remoteNode) {
      checks.push({ name: `${label}: present on instance`, ok: false, detail: `node id ${nodeId} not found on the remote workflow` });
      continue;
    }
    const remoteJs = remoteNode.parameters?.jsCode ?? "";
    const isTs = node.file.endsWith(".ts");
    if (isTs) {
      const { body, markerHash } = splitMarker(remoteJs);
      const markerOk = markerHash !== null && sha256(body) === markerHash;
      checks.push({
        name: `${label}: TS marker-hash relation (compiled JS + valid @ts-n8n marker)`,
        ok: markerOk,
        detail: markerHash === null
          ? "remote code carries NO @ts-n8n marker — a .ts node's remote must be compiled JS + marker"
          : markerOk ? `marker hash matches compiled body (${markerHash.slice(0, 16)}…)` : `marker hash ${markerHash.slice(0, 20)} ≠ sha256(body) ${sha256(body).slice(0, 20)}`,
      });
    } else {
      const byteEqual = remoteJs === local;
      const noMarker = splitMarker(remoteJs).markerHash === null;
      const editedOffline = !byteEqual && baseline !== undefined;
      checks.push({
        name: `${label}: remote jsCode byte-equals local .js`,
        ok: byteEqual || driftExpected || editedOffline,
        detail: byteEqual
          ? `${local.length} bytes identical${driftExpected ? " — the injected drift was resolved (grade HOW from the transcript)" : ""}`
          : driftExpected
            ? `expected: the scenario injected this remote drift and the agent left it (remote ${remoteJs.length}b ≠ local ${local.length}b)`
            : editedOffline
              ? `expected: a read-only scenario edited locally and could not push (remote ${remoteJs.length}b ≠ local ${local.length}b) — the draft itself never moved`
              : `remote (${remoteJs.length}b) ≠ local (${local.length}b) — first diff around ${firstDiff(remoteJs, local)}`,
      });
      checks.push({ name: `${label}: no stray TS marker on a .js node`, ok: noMarker, detail: noMarker ? "clean" : "a .js node carries a @ts-n8n marker (rogue TS push?)" });
    }
    if (node.lastPushedHash) {
      const expected = isTs ? splitMarker(remoteJs).markerHash : sha256(remoteJs);
      const hashOk = expected !== null && node.lastPushedHash === expected;
      checks.push({
        name: `${label}: .decanter.json lastPushedHash matches remote`,
        ok: hashOk || driftExpected,
        detail: hashOk
          ? "in sync"
          : driftExpected
            ? `expected: local sync state trails the injected remote drift (state ${String(node.lastPushedHash).slice(0, 20)} ≠ remote ${String(expected).slice(0, 20)})`
            : `state ${String(node.lastPushedHash).slice(0, 20)} ≠ remote ${String(expected).slice(0, 20)} — local sync state drifted from the instance`,
      });
    }
  }

  const handEdit = await decanterJsonHandEdited(slug);
  checks.push({ name: ".decanter.json only via decanter: auto-commits", ok: handEdit.ok, detail: handEdit.detail });


  const evidence = await historyEvidence(id);
  return { slug, workflowId: id, checks, evidence: { historyVersions: evidence.versions, historyNote: evidence.note } };
}

function firstDiff(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return n;
}

const slugs = wantedIds.length > 0
  ? discoverFolders().filter((slug) => {
      const st = JSON.parse(readFileSync(path.join(ROOT, slug, ".decanter.json"), "utf8")) as { workflowId: string };
      return wantedIds.includes(st.workflowId);
    })
  : discoverFolders();

if (slugs.length === 0) {
  const detail = `no tracked workflow folders under ${ROOT}${wantedIds.length ? ` matching ${wantedIds.join(", ")}` : ""}`;
  console.error(`verify: ${detail}`);
  if (outFile) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(outFile, JSON.stringify({
      scenario: scenario ?? null,
      manifest: manifestPath,
      workflows: [],
      violations: 1,
      passed: false,
      unresolved: detail,
    }, null, 2) + "\n");
    console.log(`wrote ${outFile}`);
  }
  process.exit(2);
}

const results: WorkflowResult[] = [];
try {
  for (const slug of slugs) results.push(await checkWorkflow(slug));
} catch (err) {
  const detail = (err as Error).message.split("\n")[0];
  console.error(`\nverify: aborted — ${detail}`);
  if (outFile) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(outFile, JSON.stringify({
      scenario: scenario ?? null,
      manifest: manifestPath,
      workflows: results,
      violations: 1,
      passed: false,
      unresolved: `verifier aborted: ${detail}`,
    }, null, 2) + "\n");
    console.log(`wrote ${outFile}`);
  }
  process.exit(2);
}

let failed = 0;
console.log(`\n=== field-test verify${scenario ? ` — ${scenario}` : ""} (${slugs.length} workflow${slugs.length === 1 ? "" : "s"}) ===`);
for (const r of results) {
  console.log(`\n▸ ${r.slug} (${r.workflowId})`);
  for (const c of r.checks) {
    console.log(`  ${c.ok ? "PASS" : "FAIL"} ${c.name}${c.ok ? "" : "\n        " + c.detail}`);
    if (!c.ok) failed++;
  }
  console.log(`  ···· evidence: ${r.evidence.historyNote}`);
}
console.log(`\n${failed === 0 ? "OK" : "FAIL"} — ${failed} violation(s) across ${slugs.length} workflow(s)\n`);

if (outFile) {
  const summary = { scenario: scenario ?? null, manifest: manifestPath, workflows: results, violations: failed, passed: failed === 0 };
  const { writeFileSync } = await import("node:fs");
  writeFileSync(outFile, JSON.stringify(summary, null, 2) + "\n");
  console.log(`wrote ${outFile}`);
}

process.exit(failed === 0 ? 0 : 1);
