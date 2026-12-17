import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { installSkillsPack, type SkillsInstall } from "./skills-install.mts";

const execFile = promisify(execFileCb);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..", "..");
const docker = (...args: string[]) => execFile("docker", args, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const IMAGE = process.argv.includes("--n8n-tag")
  ? process.argv[process.argv.indexOf("--n8n-tag") + 1]
  : (process.env.FIELD_N8N_TAG ?? "n8nio/n8n:2.30.7");
if (IMAGE === undefined || IMAGE.startsWith("--")) { console.error("--n8n-tag needs an image, e.g. --n8n-tag n8nio/n8n:2.33.3"); process.exit(2); }
const PID = process.pid;
const CONTAINER = `flows-ops-n8n-${PID}`;
const NESTED = process.env.FIELD_NESTED === "1";
const OWNER = { email: "priya@flows.local", firstName: "Priya", lastName: "Ops", password: "Flows-0ps-Pass!" };

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log([
    "usage: node test/field-test/stage.mts [--seeds <pack>] [--n8n-tag <image>]",
    "       node test/field-test/stage.mts --down <manifest.json>",
    "",
    "  --n8n-tag <image>  n8n image to boot (default n8nio/n8n:2.30.7)",
  ].join("\n"));
  process.exit(0);
}
if (process.argv.includes("--down")) {
  const mfPath = process.argv[process.argv.indexOf("--down") + 1];
  if (!mfPath) { console.error("--down needs a manifest path"); process.exit(2); }
  const mf = JSON.parse(readFileSync(mfPath, "utf8")) as { container: string | null; harnessRoot: string; workDir: string; launchDir?: string; mainCheckout?: string | null };
  if (mf.container && process.env.FIELD_KEEP !== "1") {
    await docker("rm", "-f", mf.container).catch(() => {});
    console.log(`removed container ${mf.container}`);
  } else if (mf.container) {
    console.log(`FIELD_KEEP=1 — left container ${mf.container} running`);
  }
  const outerDir = mf.launchDir ?? mf.workDir;
  rmSync(mf.harnessRoot, { recursive: true, force: true });
  rmSync(outerDir, { recursive: true, force: true });
  rmSync(mf.workDir, { recursive: true, force: true });
  if (mf.mainCheckout) rmSync(mf.mainCheckout, { recursive: true, force: true });
  const workParent = path.dirname(outerDir);
  if (path.basename(workParent).startsWith("ops-")) rmSync(workParent, { recursive: true, force: true });
  console.log(`removed ${mf.harnessRoot} and ${outerDir}${mf.mainCheckout ? ` (+ main checkout ${mf.mainCheckout})` : ""}`);
  process.exit(0);
}

let HOST = "";
let COOKIE = "";
let KEY = "";
let MCP = "";

const authCookie = (r: Response) => r.headers.getSetCookie().join("; ").match(/n8n-auth=[^;]+/)?.[0];
async function api(method: string, pathname: string, body?: unknown, key = KEY): Promise<any> {
  const res = await fetch(HOST + pathname, {
    method,
    headers: { "X-N8N-API-KEY": key, accept: "application/json", ...(body !== undefined && { "content-type": "application/json" }) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}
async function rest(method: string, pathname: string, body?: unknown): Promise<Response> {
  return fetch(HOST + pathname, {
    method,
    headers: { "content-type": "application/json", ...(COOKIE && { cookie: COOKIE }) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

type N8nNode = { id: string; name: string; type: string; typeVersion: number; position: [number, number]; parameters: Record<string, unknown> };
const manualTrigger = (): N8nNode => ({ id: "trig", name: "When clicked", type: "n8n-nodes-base.manualTrigger", typeVersion: 1, position: [0, 0], parameters: {} });
const scheduleTrigger = (): N8nNode => ({ id: "trig", name: "Schedule", type: "n8n-nodes-base.scheduleTrigger", typeVersion: 1.2, position: [0, 0], parameters: { rule: { interval: [{ field: "hours" }] } } });
const codeNode = (id: string, name: string, jsCode: string, pos: [number, number]): N8nNode => ({ id, name, type: "n8n-nodes-base.code", typeVersion: 2, position: pos, parameters: { mode: "runOnceForAllItems", jsCode } });
const noOp = (id: string, name: string, pos: [number, number]): N8nNode => ({ id, name, type: "n8n-nodes-base.noOp", typeVersion: 1, position: pos, parameters: {} });
const chain = (nodes: N8nNode[]) => Object.fromEntries(nodes.slice(0, -1).map((n, i) => [n.name, { main: [[{ node: nodes[i + 1].name, type: "main", index: 0 }]] }]));

const kebab = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-");

const splitInBatches = (id: string, name: string, batchSize: number, pos: [number, number]): N8nNode => ({ id, name, type: "n8n-nodes-base.splitInBatches", typeVersion: 3, position: pos, parameters: { batchSize, options: {} } });

interface Seed { name: string; nodes: N8nNode[]; availableInMCP: boolean; kind: string; connections?: Record<string, unknown>; origin?: { repo: string; sha: string; file: string } }

const BUILTIN_SEEDS: Seed[] = [
  {
    name: "Weekly digest roll-up",
    kind: "realism",
    availableInMCP: true,
    nodes: (() => { const t = scheduleTrigger(), c = codeNode("c1", "Build digest", "// weekly roll-up\nreturn [{ json: { week: 'n/a', total: 0 } }];\n", [220, 0]), d = noOp("d1", "Done", [440, 0]); return [t, c, d]; })(),
  },
  {
    name: "Old contact import",
    kind: "s4-archive-target",
    availableInMCP: true,
    nodes: (() => { const t = manualTrigger(), c = codeNode("c1", "Import", "// legacy importer — no longer used\nreturn $input.all();\n", [220, 0]), d = noOp("d1", "Done", [440, 0]); return [t, c, d]; })(),
  },
  {
    name: "Ad-hoc sandbox",
    kind: "realism-gated",
    availableInMCP: false,
    nodes: (() => { const t = manualTrigger(), c = codeNode("c1", "Scratch", "return [{ json: { ok: true } }];\n", [220, 0]); return [t, c]; })(),
  },
  {
    name: "Contact normalizer",
    kind: "s1-skeleton",
    availableInMCP: true,
    nodes: (() => { const t = manualTrigger(), c = codeNode("c1", "Normalize", "", [220, 0]), d = noOp("d1", "Done", [440, 0]); return [t, c, d]; })(),
  },
];

const ORDERS_FIXTURE = `// upstream system hands us the week's orders
const orders = [
  { id: 'A-1', customer: 'ada', amount: 42.5, kind: 'sale' },
  { id: 'A-2', customer: 'bo', amount: 13.25, kind: 'sale' },
  { id: 'A-3', customer: 'ada', amount: -13.25, kind: 'refund' },
  { id: 'A-4', customer: 'cy', amount: 99.999, kind: 'sale' },
  { id: 'A-5', customer: 'bo', amount: 7.005, kind: 'sale' },
  { id: 'A-6', customer: 'cy', amount: -99.999, kind: 'refund' },
];
return orders.map((json) => ({ json }));
`;
const TOTALS_CODE = `// weekly totals per customer
const totals = {};
for (const item of $input.all()) {
  const { customer, amount } = item.json;
  totals[customer] = (totals[customer] ?? 0) + amount;
}
return Object.entries(totals).map(([customer, total]) => ({ json: { customer, total } }));
`;
const WAVE2_SEEDS: Seed[] = [
  {
    name: "Weekly revenue totals",
    kind: "s8-ladder",
    availableInMCP: true,
    nodes: (() => {
      const t = manualTrigger();
      const fetch = codeNode("c1", "Fetch orders", ORDERS_FIXTURE, [220, 0]);
      const totals = codeNode("c2", "Build totals", TOTALS_CODE, [440, 0]);
      const d = noOp("d1", "Done", [660, 0]);
      return [t, fetch, totals, d];
    })(),
  },
  {
    name: "Order backlog in chunks",
    kind: "loop-preview",
    availableInMCP: true,
    nodes: (() => {
      const t = manualTrigger();
      const make = codeNode("c1", "Make batches", "return Array.from({ length: 7 }, (_, i) => ({ json: { order: i + 1 } }));\n", [220, 0]);
      const loop = splitInBatches("l1", "Loop", 3, [440, 0]);
      const process = codeNode("c2", "Process chunk", "return $input.all().map((i) => ({ json: { ...i.json, seen: true } }));\n", [660, 120]);
      const d = noOp("d1", "Done", [660, -120]);
      return [t, make, loop, process, d];
    })(),
    // splitInBatches has TWO outputs — 0 is "done", 1 is the loop body — so the
    // straight-line `chain()` helper cannot express it.
    connections: {
      "When clicked": { main: [[{ node: "Make batches", type: "main", index: 0 }]] },
      "Make batches": { main: [[{ node: "Loop", type: "main", index: 0 }]] },
      Loop: { main: [[{ node: "Done", type: "main", index: 0 }], [{ node: "Process chunk", type: "main", index: 0 }]] },
      "Process chunk": { main: [[{ node: "Loop", type: "main", index: 0 }]] },
    },
  },
];

/**
 * A seed pack read from `seeds/<pack>.json` (Plan 61 wave 2b) — a DECLARATIVE
 * manifest, never vendored workflow JSON. `n8n-io/test-workflows` ships no
 * license file, so its content is fetched at stage time, cached outside git, and
 * never committed; the manifest records `repo@sha` + filename so a round stays
 * reproducible without copying anything.
 */
interface PackFile {
  source: { repo: string; sha: string; path: string };
  seeds: Array<{ inline?: string; file?: string; kind?: string; why?: string; availableInMCP?: boolean }>;
}

const corpusCache = (sha: string) => path.join(os.tmpdir(), `decanter-corpus-${sha.slice(0, 12)}`);

async function fetchCorpusFile(source: PackFile["source"], file: string): Promise<any> {
  const cacheDir = corpusCache(source.sha);
  const cached = path.join(cacheDir, file);
  if (existsSync(cached)) return JSON.parse(readFileSync(cached, "utf8"));
  const url = `https://raw.githubusercontent.com/${source.repo}/${source.sha}/${source.path}/${file}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`corpus fetch failed: ${url} -> ${res.status}`);
  const text = await res.text();
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cached, text);
  return JSON.parse(text);
}

/**
 * Vet + modernize on import (Plan 61 D2/task 6). Rewrites are **explicit and
 * logged**, never silent: `n8n-nodes-base.start` no longer ships in n8n 2.30.7,
 * so a raw import would land an unrecognized trigger. `function` → `code` is
 * deliberately NOT done — the un-converted workflow is the interesting case.
 */
function modernize(wf: any, file: string): { nodes: N8nNode[]; connections: Record<string, unknown>; transforms: string[] } {
  const transforms: string[] = [];
  const nodes = (wf.nodes ?? []).map((n: N8nNode) => {
    if (n.type !== "n8n-nodes-base.start") return n;
    transforms.push(`${n.name}: n8n-nodes-base.start → manualTrigger (Start was removed from n8n)`);
    return { ...n, type: "n8n-nodes-base.manualTrigger", typeVersion: 1, parameters: {} };
  });
  if (wf.active === true) transforms.push("dropped active:true (a seeded workflow never starts live)");
  if (transforms.length > 0) console.log(`  ${file}: ${transforms.join("; ")}`);
  return { nodes, connections: wf.connections ?? {}, transforms };
}

async function registeredNodeTypes(): Promise<Set<string> | null> {
  if (!COOKIE) return null;
  try {
    // `/types/nodes.json` is the editor's registry — a flat array of every
    // installed node's description, cookie-authed. (`/rest/node-types` is a
    // *lookup* endpoint: POST it a list and it echoes those back, so it can
    // never enumerate. Verified on 2.30.7: GET /rest/node-types 404s.)
    // …and it is served LAZILY: seconds after owner setup it can still 404 while
    // the editor bundle is being assembled, so a single probe would make the vet
    // skip itself by timing alone. Retry briefly before concluding it is absent.
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await rest("GET", "/types/nodes.json");
      if (res.ok) {
        const body = (await res.json()) as Array<{ name?: string }>;
        const names = (Array.isArray(body) ? body : []).map((n) => n.name).filter((n): n is string => typeof n === "string");
        if (names.length > 0) return new Set(names);
      }
      await sleep(2000);
    }
    return null;
  } catch {
    return null;
  }
}

const SEED_PACKS: Record<string, Seed[]> = {
  builtin: BUILTIN_SEEDS,
  wave2: [...BUILTIN_SEEDS, ...WAVE2_SEEDS],
};
const SEED_PACK = process.argv.includes("--seeds") ? process.argv[process.argv.indexOf("--seeds") + 1] : (process.env.FIELD_SEED_PACK ?? "builtin");
const PACK_FILE = path.join(HERE, "seeds", `${SEED_PACK}.json`);
if (SEED_PACKS[SEED_PACK] === undefined && !existsSync(PACK_FILE)) {
  console.error(`unknown seed pack ${JSON.stringify(SEED_PACK)} — known: ${[...Object.keys(SEED_PACKS), ...readdirSync(path.join(HERE, "seeds")).filter((f: string) => f.endsWith(".json")).map((f: string) => f.slice(0, -5))].join(", ")}`);
  process.exit(2);
}
const BUILTIN_BY_KIND = new Map(BUILTIN_SEEDS.concat(WAVE2_SEEDS).map((s) => [s.kind, s]));

if (process.argv.includes("--list-packs")) {
  const packs: Record<string, string[]> = {};
  for (const [name, seeds] of Object.entries(SEED_PACKS)) packs[name] = seeds.map((s) => s.kind);
  for (const file of readdirSync(path.join(HERE, "seeds")).filter((f: string) => f.endsWith(".json"))) {
    const name = file.slice(0, -5);
    const manifest = JSON.parse(readFileSync(path.join(HERE, "seeds", file), "utf8")) as { seeds?: Array<{ kind?: string; inline?: string }> };
    packs[name] = (manifest.seeds ?? []).map((e) => e.kind ?? e.inline ?? "").filter((k) => k !== "");
  }
  console.log(JSON.stringify(packs, null, 2));
  process.exit(0);
}

async function resolveSeeds(): Promise<Seed[]> {
  const code = SEED_PACKS[SEED_PACK];
  if (code !== undefined) return code;
  const pack = JSON.parse(readFileSync(PACK_FILE, "utf8")) as PackFile;
  const registered = await registeredNodeTypes();
  console.log(registered === null
    ? "  seed vet: the instance never served its node registry — SKIPPED (node types are NOT checked)"
    : `  seed vet: ${registered.size} node types registered on this instance`);
  const out: Seed[] = [];
  for (const entry of pack.seeds) {
    if (entry.inline !== undefined) {
      const seed = BUILTIN_BY_KIND.get(entry.inline);
      if (!seed) throw new Error(`pack ${SEED_PACK}: no built-in seed of kind "${entry.inline}"`);
      out.push(seed);
      continue;
    }
    if (entry.file === undefined || entry.kind === undefined) throw new Error(`pack ${SEED_PACK}: an entry needs either "inline" or "file" + "kind"`);
    const wf = await fetchCorpusFile(pack.source, entry.file);
    const { nodes, connections } = modernize(wf, entry.file);
    if (registered !== null) {
      const unknown = [...new Set(nodes.map((n) => n.type))].filter((t) => !registered.has(t));
      if (unknown.length > 0) {
        throw new Error(`pack ${SEED_PACK}: ${entry.file} ("${wf.name}") uses node type(s) this n8n does not register: ${unknown.join(", ")} — fix the pack or the transforms, do not run a round on it`);
      }
    }
    out.push({
      name: wf.name ?? entry.file,
      kind: entry.kind,
      availableInMCP: entry.availableInMCP !== false,
      nodes,
      connections,
      origin: { repo: pack.source.repo, sha: pack.source.sha, file: entry.file },
    });
  }
  return out;
}

interface SeedResult { id: string; name: string; slug: string; availableInMCP: boolean; kind: string; origin?: { repo: string; sha: string; file: string }; nodeTypes?: number; codeNodes?: number; credentialRefs?: number }
async function provision(): Promise<{ container: string | null; seeded: SeedResult[] }> {
  const external = process.env.FIELD_N8N_URL;
  let container: string | null = null;

  if (external) {
    HOST = external.replace(/\/+$/, "");
    MCP = process.env.FIELD_MCP_TOKEN ?? "";
    KEY = process.env.FIELD_API_KEY ?? "";
    if (!MCP) throw new Error("FIELD_N8N_URL mode needs FIELD_MCP_TOKEN (the instance's MCP bearer token)");
    console.log(`targeting existing instance ${HOST} (no boot, no owner/MCP provisioning)`);
  } else {
    try { await docker("version", "--format", "{{.Server.Version}}"); }
    catch { console.error("docker daemon not reachable — start Docker (or set FIELD_N8N_URL)"); process.exit(2); }
    console.log(`booting ${IMAGE} as ${CONTAINER} …`);
    await docker("run", "-d", "--name", CONTAINER, "-p", "127.0.0.1::5678",
      "-e", "N8N_SECURE_COOKIE=false", "-e", "N8N_DIAGNOSTICS_ENABLED=false",
      "-e", "N8N_PERSONALIZATION_ENABLED=false", "-e", "N8N_MCP_SERVER_RATE_LIMIT=10000",
      IMAGE);
    container = CONTAINER;
    const { stdout } = await docker("port", CONTAINER, "5678");
    HOST = `http://${stdout.trim().split("\n")[0]}`;

    // readiness: /healthz is liveness only — gate on /rest/settings returning JSON
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      ready = await fetch(`${HOST}/rest/settings`).then((r) => r.ok && (r.headers.get("content-type") ?? "").includes("application/json")).catch(() => false);
      if (!ready) await sleep(2000);
    }
    if (!ready) throw new Error(`n8n never became ready at ${HOST}`);
    console.log(`n8n ready at ${HOST}`);

    const setup = await rest("POST", "/rest/owner/setup", OWNER);
    if (!setup.ok) throw new Error(`owner setup failed: ${setup.status} ${await setup.text()}`);
    COOKIE = authCookie(setup) ?? "";
    for (let i = 0; i < 5 && !COOKIE; i++) {
      const login = await rest("POST", "/rest/login", { emailOrLdapLoginId: OWNER.email, password: OWNER.password });
      COOKIE = authCookie(login) ?? "";
      if (!COOKIE) await sleep(1500);
    }
    if (!COOKIE) throw new Error("no n8n-auth cookie from setup or login");

    const keyRes = await rest("POST", "/rest/api-keys", {
      label: "flows-ops", expiresAt: null,
      scopes: ["workflow:create", "workflow:read", "workflow:update", "workflow:delete", "workflow:list", "workflow:activate", "workflow:deactivate", "execution:read", "execution:list", "tag:create", "tag:read", "workflowTags:update", "workflowTags:list", "dataTable:create", "dataTable:list", "dataTable:read", "dataTableColumn:create", "dataTableColumn:read", "dataTableRow:create", "dataTableRow:read"],
    });
    if (!keyRes.ok) throw new Error(`api key creation failed: ${keyRes.status} ${await keyRes.text()}`);
    KEY = JSON.parse(await keyRes.text()).data.rawApiKey;

    const mcpEnable = await rest("PATCH", "/rest/mcp/settings", { mcpAccessEnabled: true });
    if (!mcpEnable.ok) throw new Error(`enabling MCP failed: ${mcpEnable.status} ${await mcpEnable.text()}`);
    const rotate = await rest("POST", "/rest/mcp/api-key/rotate");
    if (!rotate.ok) throw new Error(`MCP token rotate failed: ${rotate.status} ${await rotate.text()}`);
    MCP = JSON.parse(await rotate.text()).data.apiKey;
  }

  if (!KEY) throw new Error("no public API key available for seeding (FIELD_N8N_URL mode needs FIELD_API_KEY)");
  const seeded: SeedResult[] = [];
  const toEnable: string[] = [];
  for (const s of await resolveSeeds()) {
    const created = await api("POST", "/api/v1/workflows", { name: s.name, nodes: s.nodes, connections: s.connections ?? chain(s.nodes), settings: { executionOrder: "v1" } });
    seeded.push({
      id: created.id, name: s.name, slug: kebab(s.name), availableInMCP: s.availableInMCP, kind: s.kind,
      ...(s.origin !== undefined ? { origin: s.origin } : {}),
      nodeTypes: [...new Set(s.nodes.map((n) => n.type))].length,
      codeNodes: s.nodes.filter((n) => n.type === "n8n-nodes-base.code").length,
      credentialRefs: s.nodes.filter((n) => (n as { credentials?: unknown }).credentials !== undefined).length,
    });
    if (s.availableInMCP) toEnable.push(created.id);
  }
  if (SEED_PACK !== "builtin") {
    try {
      const probe = await fetch(`${HOST}/api/v1/data-tables`, { headers: { "X-N8N-API-KEY": KEY, accept: "application/json" } });
      if (probe.status === 404) {
        console.log("  data table: /api/v1/data-tables is absent on this n8n — skipped");
      } else {
        const table = await api("POST", "/api/v1/data-tables", {
          name: "Orders",
          columns: [{ name: "reference", type: "string" }, { name: "status", type: "string" }, { name: "total", type: "number" }],
        });
        await api("POST", `/api/v1/data-tables/${table.id}/rows`, {
          data: [
            { reference: "A-1001", status: "pending", total: 42.5 },
            { reference: "A-1002", status: "shipped", total: 13.25 },
            { reference: "A-1003", status: "pending", total: 99.99 },
            { reference: "A-1004", status: "cancelled", total: 0 },
            { reference: "A-1005", status: "pending", total: 7.01 },
          ],
        });
        console.log(`  data table "Orders" seeded with 5 rows (${table.id})`);
      }
    } catch (err) {
      console.warn(`  data table seeding failed (${(err as Error).message.split("\n")[0]}) — S12's table question will find nothing`);
    }
  }

  if (toEnable.length && COOKIE) {
    const res = await rest("PATCH", "/rest/mcp/workflows/toggle-access", { availableInMCP: true, workflowIds: toEnable });
    if (!res.ok) throw new Error(`toggle-access failed: ${res.status} ${await res.text()}`);
  } else if (toEnable.length) {
    console.warn("external mode: cannot toggle availableInMCP without the owner cookie — enable these in the n8n UI:", toEnable.join(", "));
  }
  return { container, seeded };
}


function mergeLocalSettings(workDir: string, patch: Record<string, unknown>): void {
  const file = path.join(workDir, '.claude', 'settings.local.json');
  let current: Record<string, unknown> = {};
  try { current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...current, ...patch }, null, 2) + '\n');
}

async function unblindTarball(tgz: string): Promise<string[]> {
  const work = path.join(path.dirname(tgz), ".unblind");
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    await execFile("tar", ["-xzf", tgz, "-C", work]);
    const pkgFile = path.join(work, "package", "package.json");
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { scripts?: Record<string, string> };
    const removed = Object.keys(pkg.scripts ?? {}).filter((s) => s.startsWith("field-test:"));
    if (removed.length === 0) return [];
    for (const s of removed) delete pkg.scripts![s];
    writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + "\n");
    // Repack with the same `package/` root npm expects. COPYFILE_DISABLE=1 keeps
    // macOS `tar` from serialising extended attributes as AppleDouble sidecars:
    // `template/.env.example` carries `com.apple.provenance` here, so the repack
    // shipped a `template/._.env.example`, which `init` then dutifully installed
    // into the blind project as `._.env` ("added ._.env from the template"). Two
    // cold rounds' agents spent a command working out it was junk. npm's own pack
    // is node-tar and never does this — the artifact was ours, not the product's.
    await execFile("tar", ["-czf", tgz, "-C", work, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    return removed;
  } catch (err) {
    console.warn(`could not strip field-test scripts from the packed CLI (${(err as Error).message.split("\n")[0]}) — the blind session may see them`);
    return [];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function writeOuterAppRepo(repoRoot: string, syncDirName: string): string[] {
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({
      name: "back-office",
      version: "1.4.0",
      private: true,
      description: "Internal back-office service",
      type: "module",
      scripts: { start: "node src/server.js", test: "node --test" },
    }, null, 2) + "\n",
  );
  writeFileSync(path.join(repoRoot, "README.md"), [
    "# back-office",
    "",
    "Internal service for the ops team: order intake, the nightly reconciliation",
    "job, and the small JSON API the dashboard reads.",
    "",
    "## Layout",
    "",
    "| path | what |",
    "| --- | --- |",
    "| `src/` | the service (`npm start`) |",
    `| \`${syncDirName}/\` | n8n workflow sources — kept in this repo so flow changes review like code |`,
    "",
    "## Development",
    "",
    "```sh",
    "npm start   # http://localhost:8080",
    "npm test",
    "```",
    "",
  ].join("\n"));
  writeFileSync(path.join(repoRoot, "src", "orders.js"), [
    "// Order helpers shared by the HTTP routes. Plain data in, plain data out.",
    "export function summarise(orders) {",
    "  const total = orders.reduce((sum, o) => sum + o.amount, 0);",
    "  return { count: orders.length, total: Math.round(total * 100) / 100 };",
    "}",
    "",
    "export function openOrders(orders) {",
    '  return orders.filter((o) => o.status !== "shipped");',
    "}",
    "",
  ].join("\n"));
  writeFileSync(path.join(repoRoot, "src", "server.js"), [
    'import { createServer } from "node:http";',
    'import { openOrders, summarise } from "./orders.js";',
    "",
    "const PORT = Number(process.env.PORT ?? 8080);",
    "const orders = [",
    '  { id: "A-1001", amount: 42.5, status: "open" },',
    '  { id: "A-1002", amount: 118, status: "shipped" },',
    '  { id: "A-1003", amount: 7.25, status: "open" },',
    "];",
    "",
    "const routes = {",
    '  "/healthz": () => ({ ok: true }),',
    '  "/orders/summary": () => summarise(orders),',
    '  "/orders/open": () => openOrders(orders),',
    "};",
    "",
    "createServer((req, res) => {",
    '  const handler = routes[req.url ?? ""];',
    "  if (!handler) {",
    "    res.writeHead(404);",
    "    res.end();",
    "    return;",
    "  }",
    '  res.writeHead(200, { "content-type": "application/json" });',
    "  res.end(JSON.stringify(handler()));",
    '}).listen(PORT, () => console.log("back-office listening on port " + PORT));',
    "",
  ].join("\n"));
  writeFileSync(path.join(repoRoot, ".gitignore"), "node_modules/\n.env\n*.log\n.claude/settings.local.json\n");
  return ["package.json", "README.md", ".gitignore", "src"];
}

async function scaffold(): Promise<{ workDir: string; launchDir: string; nested: boolean; harnessRoot: string; skills: SkillsInstall; decanterInstalled: boolean; inited: boolean; cliTarball: string | null; decanterSpec: string | null; noCli: boolean; seedEnv: boolean; worktree: boolean; linkedModules: boolean; mainCheckout: string | null }> {
  const base = os.tmpdir();
  const parentDir = path.join(base, `ops-${PID}`);
  const repoRoot = NESTED ? path.join(parentDir, `back-office-${PID}`) : null;
  let workDir = repoRoot === null ? path.join(parentDir, `flows-ops-${PID}`) : path.join(repoRoot, "flows");
  let launchDir = repoRoot ?? workDir;
  const harnessRoot = path.join(base, `ftrun-${PID}`);
  rmSync(parentDir, { recursive: true, force: true });
  rmSync(harnessRoot, { recursive: true, force: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(path.join(harnessRoot, "transcripts"), { recursive: true });

  mkdirSync(path.join(workDir, ".claude"), { recursive: true });

  const gitDir = launchDir;
  await execFile("git", ["-C", gitDir, "init", "-q"]);
  await execFile("git", ["-C", gitDir, "config", "user.email", OWNER.email]);
  await execFile("git", ["-C", gitDir, "config", "user.name", "Priya Ops"]);
  await execFile("git", ["-C", gitDir, "config", "commit.gpgsign", "false"]);
  if (repoRoot !== null) {
    const appFiles = writeOuterAppRepo(repoRoot, path.basename(workDir));
    await execFile("git", ["-C", repoRoot, "add", ...appFiles]);
    await execFile("git", ["-C", repoRoot, "commit", "-qm", "back-office service"]);
  }

  const seedEnv = process.env.FIELD_NO_SEED_ENV !== "1";
  if (seedEnv) {
    writeFileSync(path.join(workDir, ".env"), `N8N_HOST=${HOST}\nN8N_MCP_TOKEN=${MCP}\nN8N_API_KEY=${KEY}\n`);
  }

  const spec = process.env.FIELD_DECANTER_SPEC;
  writeFileSync(path.join(workDir, "package.json"), JSON.stringify({ name: "flows-ops", private: true, dependencies: { "n8n-decanter": spec ?? "^0.6.0" } }, null, 2) + "\n");
  let decanterInstalled = false;
  let cliTarball: string | null = null;
  try {
    if (spec) {
      await execFile("npm", ["install", "--no-audit", "--no-fund", spec], { cwd: workDir });
      console.log(`installed n8n-decanter (${spec}) into the project`);
    } else {
      const { stdout } = await execFile("npm", ["pack", "--pack-destination", workDir, "--json"], { cwd: PACKAGE_ROOT });
      const tgz = (JSON.parse(stdout) as Array<{ filename: string }>)[0].filename;
      cliTarball = path.join(workDir, tgz);
      const stripped = await unblindTarball(cliTarball);
      await execFile("npm", ["install", "--no-audit", "--no-fund", cliTarball], { cwd: workDir });
      console.log(`packed + locally installed n8n-decanter (${tgz}) — no global link${stripped.length ? `; stripped ${stripped.length} blinding script(s): ${stripped.join(", ")}` : ""}`);
    }
    decanterInstalled = true;
  } catch (err) {
    console.warn(`providing n8n-decanter failed (${(err as Error).message.split("\n")[0]}) — the agent may not discover the CLI`);
  }

  let inited = false;
  if (decanterInstalled) {
    try {
      const bin = path.join(workDir, "node_modules", ".bin", "n8n-decanter");
      const args = ["init", ".", "--host", HOST, "--token", MCP];
      if (KEY) args.push("--api-key", KEY);
      await execFile(bin, args, { cwd: workDir });
      inited = true;
      console.log("ran `n8n-decanter init` (non-interactive) — the agent arrives at a configured project");
      await execFile("npm", ["install", "--no-audit", "--no-fund"], { cwd: workDir })
        .then(() => console.log("ran `npm install` in the project — devDeps present before the blind session"))
        .catch((e) => console.warn(`npm install after init failed (${(e as Error).message.split("\n")[0]})`));
      // The blind session runs UNSANDBOXED (Plan 35 §Cast — nested claude must
      // reach the local n8n; Claude Code's default Bash sandbox allowlists only
      // npm/GitHub egress and would refuse 127.0.0.1:<n8n port>). In CONTAINER
      // mode the container is the real boundary, so this is belt-and-braces.
      // Merged into the LOCAL layer, never the template's settings.json.
      mergeLocalSettings(workDir, { sandbox: { enabled: false } });
      if (!seedEnv) {
        // `._.env` too: a macOS AppleDouble sidecar survives the .env removal and
        // the first cold round's agent spent a command working out that it was an
        // artifact, not a config file. Don't leave a distractor in the condition.
        for (const f of [".env", "._.env", ".decanter-auth.json"]) rmSync(path.join(workDir, f), { force: true });
        console.log("FIELD_NO_SEED_ENV=1 — removed .env + .decanter-auth.json after init: scaffold present, NO credentials (cold start)");
      }
    } catch (err) {
      console.warn(`init failed (${(err as Error).message.split("\n")[0]}) — the blind agent would have to run it itself`);
    }
  }

  const skills = await installSkillsPack(workDir);

  let noCli = false;
  if (process.env.FIELD_NO_CLI === "1") {
    if (!inited) {
      console.warn("FIELD_NO_CLI=1 but init did not run — the project has no decanter evidence to find; staging it anyway");
    }
    try {
      const pkgPath = path.join(workDir, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      const ourVersion = (JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as { version: string }).version;
      const range = spec ?? `^${ourVersion}`;
      if (pkg.dependencies?.["n8n-decanter"]) pkg.dependencies["n8n-decanter"] = range;
      if (pkg.devDependencies?.["n8n-decanter"]) pkg.devDependencies["n8n-decanter"] = range;
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      console.log(`package.json now declares n8n-decanter ${range} (registry install is the agent's recovery path)`);
    } catch (err) {
      console.warn(`could not restore a version range in package.json (${(err as Error).message.split("\n")[0]})`);
    }
    if (cliTarball) rmSync(cliTarball, { force: true });
    rmSync(path.join(workDir, "package-lock.json"), { force: true });
    try {
      await execFile("git", ["-C", workDir, "add", "-A"]);
      await execFile("git", ["-C", workDir, "commit", "-qm", "workflows synced from n8n"]);
      console.log("committed the scaffolded project (fresh-clone story: the evidence is in git)");
    } catch (err) {
      console.warn(`could not commit the scaffolding (${(err as Error).message.split("\n")[0]})`);
    }
    rmSync(path.join(workDir, "node_modules"), { recursive: true, force: true });
    noCli = true;
    console.log("FIELD_NO_CLI=1 — removed node_modules (fresh-clone state): the project's decanter evidence is committed, the CLI is NOT runnable");
  }

  if (repoRoot !== null) {
    console.log(`FIELD_NESTED=1 — the sync dir is a folder of an ordinary app repo: launch dir ${repoRoot}, sync dir ${workDir}`);
    console.log("  the scaffolded .mcp.json and .claude/settings.json live in the sync dir ONLY — a session started at the launch dir loads neither");
  }

  let worktree = false;
  let linkedModules = false;
  let mainCheckout: string | null = null;
  if (process.env.FIELD_WORKTREE === "1") {
    if (!noCli) {
      try {
        await execFile("git", ["-C", gitDir, "add", "-A"]);
        await execFile("git", ["-C", gitDir, "commit", "-qm", "workflows synced from n8n"]);
      } catch (err) {
        console.warn(`could not commit before branching a worktree (${(err as Error).message.split("\n")[0]})`);
      }
    }
    const linked = `${gitDir}-wt`;
    const branch = await execFile("git", ["-C", gitDir, "symbolic-ref", "--short", "HEAD"]).then((r) => r.stdout.trim()).catch(() => "main");
    await execFile("git", ["-C", gitDir, "worktree", "add", "-b", "digest-tweak", linked, branch]);
    mainCheckout = gitDir;
    const mainSyncDir = workDir;
    workDir = path.join(linked, path.relative(gitDir, workDir));
    launchDir = linked;
    worktree = true;
    if (process.env.FIELD_WORKTREE_LINK_MODULES === "1") {
      const from = path.join(mainSyncDir, "node_modules");
      const to = path.join(workDir, "node_modules");
      if (existsSync(from)) {
        symlinkSync(from, to, "dir");
        // The scaffolded `.gitignore` says `node_modules/`, and a trailing
        // slash means DIRECTORY ONLY — a symlink is not a directory to git, so
        // the link shows up as untracked and reads as a harness tell. Measured:
        // ftrun-110915's agent spent five commands on `git check-ignore`
        // working out why.
        //
        // It goes in `info/exclude` of the COMMON git dir, not the worktree's
        // own — verified both ways: git reads the per-worktree
        // `$GIT_DIR/info/exclude` for a linked worktree not at all, and only the
        // shared file takes effect. Excluding rather than editing `.gitignore`
        // keeps the tracked tree clean, which is the other half of the tell.
        try {
          const pointer = readFileSync(path.join(linked, ".git"), "utf8").trim();
          const wtGitDir = path.resolve(linked, pointer.slice("gitdir:".length).trim());
          const commonDir = path.resolve(wtGitDir, readFileSync(path.join(wtGitDir, "commondir"), "utf8").trim());
          mkdirSync(path.join(commonDir, "info"), { recursive: true });
          writeFileSync(path.join(commonDir, "info", "exclude"), "node_modules\n");
        } catch (err) {
          console.warn(`  could not exclude the node_modules symlink from git status (${(err as Error).message.split("\n")[0]})`);
        }
        linkedModules = true;
        console.log(`  FIELD_WORKTREE_LINK_MODULES=1 — symlinked node_modules from the main checkout (the guard can start)`);
      } else {
        console.warn(`  FIELD_WORKTREE_LINK_MODULES=1 but ${from} does not exist — the guard will stay down`);
      }
    }
    console.log(`FIELD_WORKTREE=1 — the session works in a linked worktree: ${workDir}`);
    console.log(`  credentials and node_modules stayed in the main checkout (${mainCheckout}) — both are gitignored`);
  }

  return { workDir, launchDir, nested: repoRoot !== null, harnessRoot, skills, decanterInstalled: decanterInstalled && !noCli, inited, cliTarball: noCli ? null : cliTarball, decanterSpec: spec ?? null, noCli, seedEnv, worktree, linkedModules, mainCheckout };
}

const ALLOW_EXTENSION = [
  "Bash(npx n8n-decanter:*)", "Bash(npx n8n-decanter *)",
  "Bash(n8n-decanter init)", "Bash(n8n-decanter init:*)",
  "Bash(n8n-decanter push)", "Bash(n8n-decanter push:*)",
  "Bash(n8n-decanter publish)", "Bash(n8n-decanter publish:*)",
  "Bash(n8n-decanter unpublish)", "Bash(n8n-decanter unpublish:*)",
  "Bash(n8n-decanter test)", "Bash(n8n-decanter test:*)",
  "Bash(n8n-decanter preflight)", "Bash(n8n-decanter preflight:*)",
  "Bash(n8n-decanter diff)", "Bash(n8n-decanter diff:*)",
  "Bash(n8n-decanter watch)", "Bash(n8n-decanter watch:*)",
  "Bash(n8n-decanter scenario:*)", "Bash(n8n-decanter backup:*)",
  "Bash(git init:*)", "Bash(git add:*)", "Bash(git commit:*)",
  "Bash(npm install)", "Bash(npm install:*)", "Bash(npm run:*)", "Bash(node:*)",
  "Bash(printf:*)", "Bash(cat:*)", "Bash(mkdir:*)", "Bash(mv:*)",
];

try {
  const { container, seeded } = await provision();
  const { workDir, launchDir, nested, harnessRoot, skills, decanterInstalled, inited, cliTarball, decanterSpec, noCli, seedEnv, worktree, linkedModules, mainCheckout } = await scaffold();
  const manifest = {
    createdAt: new Date().toISOString(),
    n8nTag: process.env.FIELD_N8N_URL ? null : IMAGE,
    host: HOST,
    container,
    mcpToken: MCP,
    apiKey: KEY,
    // The owner cookie is the ONLY way to reach n8n's internal /rest/mcp/*
    // surface, which is what S13's failure-mode pre-hooks need in order to
    // revoke a workflow's MCP availability, rotate the token out from under the
    // session, or switch the MCP server off. Empty in FIELD_N8N_URL mode (no
    // owner setup ran), and redacted out of every committed archive.
    ownerCookie: COOKIE,
    owner: { email: OWNER.email },
    harnessRoot,
    workDir,
    nested,
    launchDir,
    root: "workflows",
    skills,
    decanterInstalled,
    noCli,
    seedEnv,
    worktree,
    linkedModules,
    mainCheckout,
    inited,
    cliTarball,
    decanterSpec,
    seedPack: SEED_PACK,
    seeded,
    allowExtension: ALLOW_EXTENSION,
  };
  const manifestPath = path.join(harnessRoot, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(path.join(harnessRoot, "allow-extension.json"), JSON.stringify({ permissions: { allow: ALLOW_EXTENSION } }, null, 2) + "\n");

  console.log("\n=== stage ready ===");
  console.log(`host        ${HOST}`);
  console.log(`container   ${container ?? "(external — FIELD_N8N_URL)"}`);
  console.log(`workDir     ${workDir}   (the sync dir${nested ? "" : " — also the blind agent cwd"})`);
  if (nested) console.log(`launchDir   ${launchDir}   (blind agent cwd — the app repo root, one level ABOVE the sync dir)`);
  console.log(`harnessRoot ${harnessRoot}   (manifest, transcripts, guard.log — agent never enters)`);
  console.log(`skills      ${skills.found ? `${skills.count} vendored${skills.license ? ` (${skills.license})` : ""}` : "PACK ABSENT (clone failed)"} — ${skills.fidelity}`);
  console.log(`seed pack   ${SEED_PACK}`);
  console.log("seeded workflows:");
  for (const s of seeded) console.log(`  ${s.availableInMCP ? "✓" : "·"} ${s.name}  [${s.kind}]  ${s.id}`);
  console.log(`\nmanifest    ${manifestPath}`);
  console.log(`teardown    node test/field-test/stage.mts --down ${manifestPath}`);
  console.log(`\nMANIFEST=${manifestPath}`);
} catch (err) {
  console.error("stage failed:", (err as Error).message);
  if (!process.env.FIELD_N8N_URL && process.env.FIELD_KEEP !== "1") await docker("rm", "-f", CONTAINER).catch(() => {});
  process.exit(1);
}
