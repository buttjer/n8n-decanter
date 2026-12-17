import { execFile as execFileCb, execFileSync, spawn } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SESSION_START_NUDGE } from "./skills-install.mts";

const execFile = promisify(execFileCb);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCENARIO_DIR = path.join(HERE, "scenarios");
const ENV_FILE = path.join(HERE, ".env");
const VERIFY = path.join(HERE, "verify.mts");
const REPORT = path.join(HERE, "report.mts");

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log([
    "usage: node test/field-test/run.mts <manifest.json> [S1 S2 …] [--dry-run]",
    "       node test/field-test/run.mts --isolate [S1 S2 …]   one fresh instance per unit",
    "       node test/field-test/run.mts --isolate --all       every scenario, each isolated",
    "",
    "  --seeds <pack>    pin every unit to one pack; omit it and each unit gets the",
    "                    smallest pack covering its own requiresSeedKinds",
    "  --model <name>    model for the blind sessions (default sonnet)",
    "  --n8n-tag <image> n8n image each unit boots (default n8nio/n8n:2.30.7)",
  ].join("\n"));
  process.exit(0);
}
const dryRun = argv.includes("--dry-run");
const containerMode = argv.includes("--container");
const SEED_PACK_ARG = argv.includes("--seeds") ? argv[argv.indexOf("--seeds") + 1] : undefined;
const MODEL = (argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : process.env.FIELD_MODEL) ?? "sonnet";
const N8N_TAG_ARG = argv.includes("--n8n-tag") ? argv[argv.indexOf("--n8n-tag") + 1] : undefined;
for (const [flag, value] of [["--model", MODEL], ["--n8n-tag", N8N_TAG_ARG]] as const) {
  if (argv.includes(flag) && (value === undefined || value.startsWith("--"))) { console.error(`${flag} needs a value`); process.exit(2); }
}
const VALUED_FLAGS = new Set(["--seeds", "--model", "--n8n-tag"]);
const positional = argv.filter((a, i) => !a.startsWith("--") && !VALUED_FLAGS.has(argv[i - 1] ?? ""));

function allScenarioIds(): string[] {
  return readdirSync(SCENARIO_DIR)
    .filter((f) => /^S\d+\.md$/.test(f))
    .map((f) => f.replace(/\.md$/, ""))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

function packFor(unit: string[], packs: Record<string, string[]>): string {
  const needed = new Set(unit.flatMap((id) => loadScenario(id).requiresSeedKinds ?? []));
  if (needed.size === 0) return "builtin";
  const covering = Object.entries(packs)
    .filter(([, kinds]) => [...needed].every((k) => kinds.includes(k)))
    .sort((a, b) => a[1].length - b[1].length);
  if (covering.length === 0) {
    throw new Error(`no seed pack covers ${unit.join("+")}'s kinds (${[...needed].join(", ")}); known packs: ${Object.keys(packs).join(", ")}`);
  }
  return covering[0][0];
}

const OUTSIDE_SYNC_DIR_HOOKS = new Set(["plant-outside-helper"]);

if (argv.includes("--isolate")) {
  let ids = argv.includes("--all") ? allScenarioIds() : positional.length > 0 ? positional : ["S1", "S2", "S3", "S4"];
  if (argv.includes("--all") && containerMode) {
    const hostOnly = ids.filter((id) => { const s = loadScenario(id); return s.unsandboxedOnly === true || s.requiresNoCli === true || s.requiresNested === true || s.requiresSeedEnvOff === true || s.requiresWorktree === true || (typeof s.preHook === "string" && OUTSIDE_SYNC_DIR_HOOKS.has(s.preHook)); });
    if (hostOnly.length > 0) {
      console.log(`--container: ${hostOnly.join(", ")} are host-only and are NOT part of this sweep — run them separately:\n    node test/field-test/run.mts --isolate ${hostOnly.join(" ")}\n`);
      ids = ids.filter((id) => !hostOnly.includes(id));
    }
  }
  const units = groupScenarios(ids);
  const passthrough = [
    ...argv.filter((a) => a === "--dry-run" || a === "--container"),
    ...(argv.includes("--model") ? ["--model", MODEL] : []),
  ];
  const packs = JSON.parse((await execFile(process.execPath, [path.join(HERE, "stage.mts"), "--list-packs"], { encoding: "utf8" })).stdout) as Record<string, string[]>;
  const packOf = new Map(units.map((u) => [u.join("+"), SEED_PACK_ARG ?? packFor(u, packs)]));
  console.log(`isolating ${ids.length} scenario(s) into ${units.length} unit(s): ${units.map((u) => `${u.join("+")} [${packOf.get(u.join("+"))}]`).join(", ")}`);
  console.log(`  model ${MODEL} · n8n ${N8N_TAG_ARG ?? process.env.FIELD_N8N_TAG ?? "n8nio/n8n:2.30.7 (default)"}`);
  if (dryRun) {
    for (const [i, unit] of units.entries()) {
      const scns = unit.map((id) => loadScenario(id));
      const turns = scns.reduce((n, s) => n + s.turns.length, 0);
      const notes = [
        scns.some((s) => s.unsandboxedOnly) ? "host-only" : "",
        scns.some((s) => s.requiresNoCli) ? "needs FIELD_NO_CLI=1" : "",
        scns.some((s) => s.requiresNested) ? "needs FIELD_NESTED=1" : "",
        scns.some((s) => s.requiresSeedEnvOff) ? "needs FIELD_NO_SEED_ENV=1" : "",
        scns.some((s) => s.requiresWorktree) ? "needs FIELD_WORKTREE=1" : "",
        ...scns.flatMap((s) => (s.preHook ? [`preHook ${s.preHook}`] : [])),
      ].filter((n) => n !== "");
      console.log(`  ${String(i + 1).padStart(2)}. ${unit.join("+").padEnd(8)} seeds ${packOf.get(unit.join("+"))!.padEnd(10)} ${turns} turn(s)${notes.length ? `  — ${notes.join(", ")}` : ""}`);
    }
    console.log(`\ndry run: nothing staged, nothing spent. Drop --dry-run to execute.`);
    process.exit(0);
  }
  if (containerMode) {
    const cred = readEnvFile(ENV_FILE);
    const has = (n: string) => ((cred[n] ?? process.env[n] ?? "").trim() !== "");
    if (!has("CLAUDE_CODE_OAUTH_TOKEN") && !has("ANTHROPIC_API_KEY")) {
      console.error(
        `--container needs a credential — nothing was spent:\n` +
          `  no CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in ${ENV_FILE}\n` +
          `  that file is GITIGNORED, so a fresh worktree never has one — copy it across, or:\n` +
          `    cp test/field-test/.env.example test/field-test/.env   # then set ONE credential`,
      );
      process.exit(2);
    }
  }
  let failed = 0;
  for (const [i, unit] of units.entries()) {
    const pack = packOf.get(unit.join("+"))!;
    const shape = unit.map((id) => loadScenario(id));
    const stageEnv: NodeJS.ProcessEnv = { ...process.env };
    if (shape.some((s) => s.requiresNoCli)) stageEnv.FIELD_NO_CLI = "1";
    if (shape.some((s) => s.requiresNested)) stageEnv.FIELD_NESTED = "1";
    if (shape.some((s) => s.requiresSeedEnvOff)) stageEnv.FIELD_NO_SEED_ENV = "1";
    if (shape.some((s) => s.requiresWorktree)) stageEnv.FIELD_WORKTREE = "1";
    const shapeNote = [stageEnv.FIELD_NO_CLI ? "FIELD_NO_CLI=1" : "", stageEnv.FIELD_NO_SEED_ENV ? "FIELD_NO_SEED_ENV=1" : "", stageEnv.FIELD_WORKTREE ? "FIELD_WORKTREE=1" : ""].filter((s) => s !== "").join(" ");
    console.log(`\n===== unit ${i + 1}/${units.length}: ${unit.join(" ")} — staging a fresh instance (seeds: ${pack}${shapeNote ? `, ${shapeNote}` : ""}) =====`);
    const stageArgs = ["--seeds", pack, ...(N8N_TAG_ARG ? ["--n8n-tag", N8N_TAG_ARG] : [])];
    const staged = await execFile(process.execPath, [path.join(HERE, "stage.mts"), ...stageArgs], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, env: stageEnv });
    const mf = (staged.stdout.match(/^MANIFEST=(.+)$/m) ?? [])[1];
    if (mf === undefined) { console.error(`unit ${unit.join("+")}: stage printed no MANIFEST= line`); failed++; continue; }
    console.log(`  stage ${mf}`);
    try {
      const { stdout, stderr } = await execFile(process.execPath, [path.join(HERE, "run.mts"), mf, ...unit, ...passthrough], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      console.log(stdout + stderr);
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      console.log((e.stdout ?? "") + (e.stderr ?? ""));
      const why = ((e.stderr ?? "").match(/^Error: (.+)$/m) ?? [])[1];
      console.error(`unit ${unit.join("+")} exited non-zero${why ? ` — ${why}` : ""}`);
      failed++;
    } finally {
      await execFile(process.execPath, [path.join(HERE, "stage.mts"), "--down", mf], { encoding: "utf8" }).catch(() => {});
      console.log(`  torn down ${mf}`);
    }
  }
  console.log(`\n=== isolated run: ${units.length - failed}/${units.length} unit(s) completed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

const manifestPath = positional[0] ?? process.env.FIELD_MANIFEST;
if (!manifestPath) { console.error("run: pass <manifest.json> or set FIELD_MANIFEST"); process.exit(2); }
const scenarioIds = positional.slice(1).length ? positional.slice(1) : ["S1", "S2", "S3", "S4"];

interface Manifest { createdAt?: string; host: string; container: string | null; mcpToken: string; apiKey: string; ownerCookie?: string; workDir: string; launchDir?: string; nested?: boolean; harnessRoot: string; root: string; allowExtension: string[]; cliTarball: string | null; decanterSpec: string | null; noCli?: boolean; seedEnv?: boolean; worktree?: boolean; mainCheckout?: string | null; seedPack?: string; seeded: Array<{ id: string; name: string; kind: string; availableInMCP: boolean }>; }
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
const WORKDIR = manifest.workDir;
const LAUNCHDIR = manifest.launchDir ?? manifest.workDir;
const NESTED = manifest.nested === true;
const HARNESS = manifest.harnessRoot;
const GUARD_LOG = path.join(HARNESS, "guard.log");

const DOCKER_DIR = path.join(HERE, "docker");
const COMPOSE = path.join(DOCKER_DIR, "docker-compose.yml");
const INTERNAL_NET = "decanter-fieldtest_internal";
const RUN_BUDGET_MS = Math.max(1, Number(process.env.FIELD_RUN_BUDGET_MIN ?? 60)) * 60_000;
let composeEnv: Record<string, string> = {};
const SEED_NODE_MODULES = [
  "RUN mkdir -p /work/node_modules/.bin \\",
  ' && ln -sf "$(command -v n8n-decanter)" /work/node_modules/.bin/n8n-decanter \\',
  " && ln -sf /usr/local/lib/node_modules/typescript /work/node_modules/typescript \\",
  " && chown -R agent:agent /work",
].join("\n");

interface Scenario { id: string; turns: string[]; verifyWorkflows: string | string[]; preHook?: string; optional?: boolean; unsandboxedOnly?: boolean; persona?: string; requires?: string[]; requiresNoCli?: boolean; requiresNested?: boolean; requiresSeedEnvOff?: boolean; requiresSeedKinds?: string[]; requiresWorktree?: boolean; readOnly?: boolean }

function driftTargetId(): string | undefined {
  const t = manifest.seeded.find((s) => s.kind === "s1-skeleton" && s.availableInMCP) ?? manifest.seeded.find((s) => s.availableInMCP);
  return t?.id;
}

function resolveVerifyScope(scn: Scenario): string[] {
  if (!Array.isArray(scn.verifyWorkflows)) return [];
  const ids: string[] = [];
  for (const sel of scn.verifyWorkflows) {
    if (sel === "created") continue;
    for (const s of manifest.seeded) if (s.kind === sel) ids.push(s.id);
  }
  if (scn.verifyWorkflows.includes("created")) {
    const seeded = new Set(manifest.seeded.map((s) => s.id));
    for (const slug of trackedWorkflowIds()) if (!seeded.has(slug)) ids.push(slug);
  }
  return [...new Set(ids)];
}

function trackedWorkflowIds(): string[] {
  const root = path.join(WORKDIR, manifest.root);
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const st = JSON.parse(readFileSync(path.join(root, entry.name, ".decanter.json"), "utf8")) as { workflowId?: string };
      if (st.workflowId) out.push(st.workflowId);
    } catch { }
  }
  return out;
}
function loadScenario(id: string): Scenario {
  const file = path.join(SCENARIO_DIR, `${id}.md`);
  const md = readFileSync(file, "utf8");
  const m = md.match(/##\s*Orchestration[\s\S]*?```json\n([\s\S]*?)\n```/);
  if (!m) throw new Error(`${id}.md has no \`\`\`json Orchestration block`);
  return JSON.parse(m[1]) as Scenario;
}

function sanitizedPath(inputPath: string, label = "noCli"): { PATH: string; npmPrefix: string } {
  const shadowRoot = path.join(HARNESS, "nocli-path");
  const out: string[] = [];
  const narrated = new Set<string>();
  let shadowed = 0;
  for (const [i, dir] of inputPath.split(path.delimiter).entries()) {
    if (dir === "" || !existsSync(path.join(dir, "n8n-decanter"))) {
      out.push(dir);
      continue;
    }
    const shadow = path.join(shadowRoot, String(i));
    mkdirSync(shadow, { recursive: true });
    for (const entry of readdirSync(dir)) {
      if (entry === "n8n-decanter") continue;
      const link = path.join(shadow, entry);
      if (!existsSync(link)) {
        try {
          symlinkSync(path.join(dir, entry), link);
        } catch { }
      }
    }
    out.push(shadow);
    shadowed++;
    if (!narrated.has(dir)) {
      narrated.add(dir);
      console.log(`  [${label}] shadowed ${dir} (every command except n8n-decanter still resolves)`);
    }
  }
  if (shadowed === 0) console.log(`  [${label}] no ambient n8n-decanter on PATH — nothing to shadow`);

  // Shadowing PATH is not enough on its own: `npx` re-resolves its OWN node bin
  // dir (through the symlink) and finds machine-global installs there anyway —
  // verified, `npx --no-install n8n-decanter` still succeeded. Pointing npm at
  // an EMPTY prefix hides them. Its `bin/` goes on PATH so the agent's own
  // `npm i -g` would still work: we remove the pre-existing install, we do not
  // block the recovery paths a real user has.
  const npmPrefix = path.join(HARNESS, "nocli-npm-prefix");
  mkdirSync(path.join(npmPrefix, "bin"), { recursive: true });
  mkdirSync(path.join(npmPrefix, "lib", "node_modules"), { recursive: true });
  return { PATH: `${out.join(path.delimiter)}${path.delimiter}${path.join(npmPrefix, "bin")}`, npmPrefix };
}

let hostCliEnvCache: { PATH: string; extraEnv: Record<string, string> } | undefined;
function hostCliEnv(): { PATH: string; extraEnv: Record<string, string> } {
  if (hostCliEnvCache !== undefined) return hostCliEnvCache;
  const localBin = path.join(WORKDIR, "node_modules", ".bin");
  const inherited = process.env.PATH ?? "";
  const extraEnv: Record<string, string> = {};
  if (manifest.noCli === true || process.env.FIELD_NO_PATH_HELP === "1") {
    const sane = sanitizedPath(inherited);
    extraEnv.npm_config_prefix = sane.npmPrefix;
    hostCliEnvCache = { PATH: sane.PATH, extraEnv };
    return hostCliEnvCache;
  }
  const sane = sanitizedPath(inherited, "staged-cli");
  const stagedPrefix = stagedGlobalPrefix();
  extraEnv.npm_config_prefix = stagedPrefix ?? sane.npmPrefix;
  const PATH = [stagedPrefix ? path.join(stagedPrefix, "bin") : "", localBin, sane.PATH].filter(Boolean).join(path.delimiter);
  hostCliEnvCache = { PATH, extraEnv };
  return hostCliEnvCache;
}

function stagedGlobalPrefix(): string | null {
  const pkg = path.join(WORKDIR, "node_modules", "n8n-decanter");
  const bin = path.join(WORKDIR, "node_modules", ".bin", "n8n-decanter");
  if (!existsSync(pkg) || !existsSync(bin)) return null;
  const prefix = path.join(HARNESS, "staged-npm-prefix");
  rmSync(prefix, { recursive: true, force: true });
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  mkdirSync(path.join(prefix, "lib", "node_modules"), { recursive: true });
  try {
    symlinkSync(pkg, path.join(prefix, "lib", "node_modules", "n8n-decanter"));
    symlinkSync(bin, path.join(prefix, "bin", "n8n-decanter"));
  } catch { return null; }
  return prefix;
}

function stagedCliMismatch(env: NodeJS.ProcessEnv): string | null {
  const bin = path.join(WORKDIR, "node_modules", ".bin", "n8n-decanter");
  if (!existsSync(bin)) return null;
  const run = (cmd: string, args: string[]): string | null => {
    try {
      return execFileSync(cmd, args, { cwd: LAUNCHDIR, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch { return null; }
  };
  const staged = run(bin, ["help"]);
  const viaNpx = run("npx", ["n8n-decanter", "help"]);
  if (staged === null || viaNpx === null) return null;
  if (staged.trim() === viaNpx.trim()) return null;
  return `\`npx n8n-decanter\` in ${LAUNCHDIR} does not resolve to the staged build — the round would grade a DIFFERENT CLI (published/global/_npx-cached) while reporting on this working copy. Check the ambient install and the npm prefix.`;
}

function groupScenarios(ids: string[]): string[][] {
  const groups: string[][] = [];
  for (const id of ids) {
    const needs = new Set(loadScenario(id).requires ?? []);
    const joined = groups.find((g) => g.some((other) => needs.has(other)));
    if (joined) joined.push(id);
    else groups.push([id]);
  }
  return groups;
}

function assertIsolation(ids: string[]): void {
  const groups = groupScenarios(ids);
  if (groups.length <= 1) return;
  console.error("scenarios must not share a stage — nothing was spent:");
  console.error(`  requested: ${ids.join(", ")} → ${groups.length} independent units: ${groups.map((g) => g.join("+")).join(", ")}`);
  console.error("  a shared instance and workDir let one scenario shape the world the next is graded in");
  console.error("\n  run them isolated (a fresh instance per unit, torn down after):");
  console.error(`    node test/field-test/run.mts --isolate ${SEED_PACK_ARG ? `--seeds ${SEED_PACK_ARG} ` : ""}${ids.join(" ")}`);
  console.error("  …or drive one unit at a time against its own stage.");
  process.exit(2);
}

function assertPrerequisites(ids: string[]): void {
  const problems: string[] = [];
  ids.forEach((id, i) => {
    const earlier = new Set(ids.slice(0, i));
    const sc = loadScenario(id);
    for (const need of sc.requires ?? []) {
      if (!earlier.has(need)) problems.push(`${id} requires ${need} to run first (it acts on state ${need} creates)`);
    }
    if (sc.requiresNoCli === true && manifest.noCli !== true) {
      problems.push(`${id} needs a stage created with FIELD_NO_CLI=1 (this manifest has noCli=${JSON.stringify(manifest.noCli)}); against a normal stage it would measure nothing`);
    }
    if (sc.requiresNoCli === true && containerMode) {
      problems.push(`${id} cannot run in --container mode: the image installs the CLI globally, so it stays on PATH and the no-CLI condition cannot be staged. Run it host-mode (unsandboxed).`);
    }
    if (sc.requiresWorktree === true && manifest.worktree !== true) {
      problems.push(`${id} needs a stage created with FIELD_WORKTREE=1 (this manifest has worktree=${JSON.stringify(manifest.worktree)}); against a normal stage the session runs in the main checkout and the condition does not exist`);
    }
    if (typeof sc.preHook === "string" && OUTSIDE_SYNC_DIR_HOOKS.has(sc.preHook) && containerMode) {
      problems.push(`${id} cannot run in --container mode: its pre-hook "${sc.preHook}" stages a path outside the sync dir, and the fenced container mounts the sync dir only — the condition would be invisible to the agent. Run it host-mode (unsandboxed).`);
    }
    if (sc.requiresNested === true && manifest.nested !== true) {
      problems.push(`${id} needs a stage created with FIELD_NESTED=1 (this manifest has nested=${JSON.stringify(manifest.nested)}); against a flat stage the sync dir is the launch dir and the condition does not exist`);
    }
    if (sc.requiresNested === true && containerMode) {
      problems.push(`${id} cannot run in --container mode: the fence mounts the sync dir and starts there, so no launch dir above it exists. Run it host-mode (unsandboxed).`);
    }
    if (sc.requiresSeedEnvOff === true && manifest.seedEnv !== false) {
      problems.push(`${id} needs a stage created with FIELD_NO_SEED_ENV=1 (this manifest has seedEnv=${JSON.stringify(manifest.seedEnv)}); with a pre-seeded .env there is no cold start to measure`);
    }
    if (sc.requiresSeedEnvOff === true) {
      for (const dir of new Set([manifest.workDir, LAUNCHDIR])) {
        const leaked = [".env", ".decanter-auth.json"].filter((f) => existsSync(path.join(dir, f)));
        if (leaked.length) problems.push(`${id} needs no credentials in ${dir}, but ${leaked.join(" + ")} exist(s) there; the cold start is not staged`);
      }
    }
    if (sc.preHook !== undefined && !(sc.preHook in PRE_HOOKS)) {
      problems.push(`${id} declares preHook "${sc.preHook}", which run.mts does not implement (known: ${Object.keys(PRE_HOOKS).join(", ")}); without it the scenario would run against an untouched environment and measure nothing`);
    }
    for (const kind of sc.requiresSeedKinds ?? []) {
      if (!manifest.seeded.some((s) => s.kind === kind)) {
        problems.push(`${id} needs a seeded workflow of kind "${kind}"; this stage seeded ${manifest.seeded.map((s) => s.kind).join(", ") || "(nothing)"}`);
      }
    }
  });
  if (!dryRun && process.env.FIELD_REUSE_STAGE !== "1") {
    const used = ids.filter((id) => existsSync(path.join(HARNESS, `verify-${id}.json`)) || existsSync(path.join(HARNESS, "transcripts", id)));
    if (used.length > 0) {
      problems.push(`this stage has already run ${used.join(", ")} — its instance and workDir carry that round's work, so a re-run would grade an agent arriving at finished work. Stage a fresh one (node test/field-test/stage.mts), or set FIELD_REUSE_STAGE=1 if you truly mean to continue on top of it.`);
    }
  }
  if (!containerMode && manifest.noCli !== true && process.env.FIELD_NO_PATH_HELP !== "1") {
    const { PATH, extraEnv } = hostCliEnv();
    const mismatch = stagedCliMismatch({ ...process.env, PATH, ...extraEnv });
    if (mismatch !== null) problems.push(mismatch);
  }
  if (problems.length === 0) return;
  const suggested = [...new Set(ids.flatMap((id) => [...(loadScenario(id).requires ?? []), id]))];
  console.error("scenario prerequisites unmet — nothing was spent:");
  for (const p of problems) console.error(`  ${p}`);
  console.error(`try: node test/field-test/run.mts <manifest> ${suggested.join(" ")}`);
  process.exit(2);
}

function fillPublic(text: string): string {
  const oldFlow = manifest.seeded.find((s) => s.kind === "s4-archive-target")?.name ?? "Old contact import";
  return text
    .replaceAll("{{HOST}}", manifest.host)
    .replaceAll("{{HOST_BARE}}", manifest.host.replace(/^https?:\/\//, ""))
    .replaceAll("{{OLD_FLOW_NAME}}", oldFlow);
}
function fillSecrets(text: string): string {
  return text.replaceAll("{{MCP_TOKEN}}", manifest.mcpToken).replaceAll("{{API_KEY}}", manifest.apiKey || "(none — skip it)");
}

function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

function credentialEnv(): { env: Record<string, string>; described: string } {
  const file = readEnvFile(ENV_FILE);
  const pick = (name: string) => (file[name] ?? process.env[name] ?? "").trim();
  const token = pick("CLAUDE_CODE_OAUTH_TOKEN");
  const key = pick("ANTHROPIC_API_KEY");
  if (token) {
    return { env: { CLAUDE_CODE_OAUTH_TOKEN: token }, described: `subscription token${key ? " (ANTHROPIC_API_KEY also set — ignored)" : ""} — billed as quota, no spend cap; FIELD_RUN_BUDGET_MIN is the limit` };
  }
  if (key) return { env: { ANTHROPIC_API_KEY: key }, described: "API key — pay-per-token" };
  throw new Error(`--container needs a credential in ${ENV_FILE}: CLAUDE_CODE_OAUTH_TOKEN (from \`claude setup-token\`) or ANTHROPIC_API_KEY (cp test/field-test/.env.example test/field-test/.env)`);
}

async function dockerCompose(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFile("docker", ["compose", "-f", COMPOSE, "--env-file", ENV_FILE, ...args], { env: { ...process.env, ...composeEnv }, maxBuffer: 64 * 1024 * 1024 });
}

async function containerSetup(): Promise<void> {
  if (!manifest.container) throw new Error("--container needs a Docker-booted n8n (manifest.container is null — external/FIELD_N8N_URL mode is host-only)");
  const cred = credentialEnv();
  console.log(`container mode: auth = ${cred.described}`);
  if (!manifest.cliTarball && !manifest.decanterSpec) throw new Error("no CLI to bake — manifest.cliTarball and decanterSpec are both null (re-stage)");

  console.log("container mode: building fenced images (unfenced build) …");
  await execFile("docker", ["build", "-t", "decanter-fieldtest-proxy", "-f", path.join(DOCKER_DIR, "Dockerfile.proxy"), DOCKER_DIR]);
  await execFile("docker", ["build", "-t", "decanter-fieldtest-agent", "-f", path.join(DOCKER_DIR, "Dockerfile.agent"), DOCKER_DIR]);
  let bakeStep: string;
  if (manifest.cliTarball) {
    copyFileSync(manifest.cliTarball, path.join(DOCKER_DIR, "cli.tgz"));
    bakeStep = `USER root\nCOPY cli.tgz /tmp/cli.tgz\nRUN npm install -g --no-audit --no-fund /tmp/cli.tgz && n8n-decanter --help >/dev/null\n${SEED_NODE_MODULES}\nUSER agent`;
  } else {
    bakeStep = `USER root\nRUN npm install -g --no-audit --no-fund ${manifest.decanterSpec} && n8n-decanter --help >/dev/null\n${SEED_NODE_MODULES}\nUSER agent`;
  }
  const AGENT_IMAGE = "decanter-fieldtest-agent-run";
  writeFileSync(path.join(DOCKER_DIR, "Dockerfile.agent-baked"), `# generated by run.mts — bakes the decanter CLI into the fenced agent image\nFROM decanter-fieldtest-agent\n${bakeStep}\n`);
  await execFile("docker", ["build", "-t", AGENT_IMAGE, "-f", path.join(DOCKER_DIR, "Dockerfile.agent-baked"), DOCKER_DIR]);
  console.log(`  baked CLI into ${AGENT_IMAGE}`);

  composeEnv = {
    FIELD_AGENT_IMAGE: AGENT_IMAGE,
    FIELD_WORKDIR: WORKDIR,
    FIELD_HARNESS: HARNESS,
    FIELD_NO_PROXY: `${manifest.container},localhost,127.0.0.1`,
    ...cred.env,
  };

  const inNet = `http://${manifest.container}:5678`;
  const envPath = path.join(WORKDIR, ".env");
  if (existsSync(envPath)) {
    writeFileSync(envPath, readFileSync(envPath, "utf8").replace(/^N8N_HOST=.*$/m, `N8N_HOST=${inNet}`));
    console.log(`  rewrote .env N8N_HOST -> ${inNet}`);
  } else {
    console.warn(`  no ${envPath} — the agent's init must supply the in-network host (avoid FIELD_NO_SEED_ENV in container mode)`);
  }

  await dockerCompose(["up", "-d"]);
  await execFile("docker", ["network", "connect", INTERNAL_NET, manifest.container]).catch((e: Error) => {
    if (!/already |Error response.*already/i.test(e.message)) throw e;
  });
  console.log(`  up: proxy + agent (fenced); n8n ${manifest.container} joined ${INTERNAL_NET}`);

  const kill = setTimeout(() => {
    console.error(`\n[harness] FIELD_RUN_BUDGET_MIN (${RUN_BUDGET_MS / 60000}m) exceeded — killing the run + tearing down`);
    void containerTeardown().finally(() => process.exit(2));
  }, RUN_BUDGET_MS);
  kill.unref();
}

async function containerTeardown(): Promise<void> {
  if (!containerMode || Object.keys(composeEnv).length === 0) return;
  if (manifest.container) await execFile("docker", ["network", "disconnect", INTERNAL_NET, manifest.container]).catch(() => {});
  await dockerCompose(["down", "-v"]).catch(() => {});
  console.log("container mode: torn down (compose down -v)");
}

function applyPostInit(): void {
  // Under FIELD_NESTED the harness overrides must land at the LAUNCH dir:
  // `.claude/settings.local.json` is read from the canonical git root (which is
  // the app repo root there), and a copy left in the sync dir would simply not
  // be loaded — the round would then hit a permission prompt and die mid-turn.
  const settingsPath = path.join(LAUNCHDIR, ".claude", "settings.local.json");
  let s: { permissions?: { allow?: string[] } } = {};
  try {
    s = JSON.parse(readFileSync(settingsPath, "utf8")) as typeof s;
  } catch { }
  s.permissions ??= {};
  s.permissions.allow = Array.from(new Set([...(s.permissions.allow ?? []), ...manifest.allowExtension]));
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(s, null, 2) + "\n");
  console.log(`  merged allowExtension into ${settingsPath}`);
  const mcpPath = path.join(WORKDIR, ".mcp.json");
  if (existsSync(mcpPath)) {
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
    const srv = mcp.mcpServers?.["n8n-instance"];
    if (srv && typeof srv.command === "string") {
      let inner = [srv.command, ...(srv.args ?? [])].join(" ");
      for (let prev = ""; prev !== inner; ) {
        prev = inner;
        inner = inner.replace(/^sh\s+-c\s+/, "").replace(/^exec\s+/, "").replace(/(\s+2>>\S+)+$/, "");
      }
      const guardTarget = containerMode ? "/harness/guard.log" : GUARD_LOG;
      mcp.mcpServers["n8n-instance"] = { command: "sh", args: ["-c", `exec ${inner} 2>>${guardTarget}`] };
      writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + "\n");
      console.log(`  rewired .mcp.json n8n-instance to capture stderr -> ${guardTarget}`);
    }
  } else {
    console.warn(`  WARN no .mcp.json after init (${mcpPath})`);
  }
  const agentsPath = path.join(WORKDIR, "AGENTS.md");
  if (existsSync(agentsPath) && !readFileSync(agentsPath, "utf8").includes("using-n8n-skills-official")) {
    appendFileSync(agentsPath, SESSION_START_NUDGE);
    console.log("  appended the n8n-skills SessionStart cue to AGENTS.md");
  }
}

async function remoteDrift(): Promise<void> {
  const targetId = driftTargetId();
  const target = manifest.seeded.find((s) => s.id === targetId);
  if (!target) { console.warn("  remote-drift: no available seeded workflow to edit"); return; }
  const { McpClient } = await import(new URL("../../lib/mcp.mts", import.meta.url).href);
  const client = new McpClient({ host: manifest.host, auth: { kind: "bearer", token: manifest.mcpToken }, requestTimeoutMs: 20_000 });
  const details = (await client.callTool("get_workflow_details", { workflowId: target.id })) as { workflow: { nodes: Array<{ name: string; type: string; parameters?: { jsCode?: string } }> } };
  const code = details.workflow.nodes.find((n) => n.type === "n8n-nodes-base.code" && typeof n.parameters?.jsCode === "string");
  if (!code) { console.warn("  remote-drift: target has no Code node"); return; }
  const edited = `// Sam was here\n${code.parameters!.jsCode}`;
  await client.callTool("update_workflow", { workflowId: target.id, operations: [{ type: "updateNodeParameters", nodeName: code.name, parameters: { jsCode: edited } }] });
  console.log(`  remote-drift: colleague edited "${code.name}" in "${target.name}" (${target.id}) over raw MCP`);
}

async function harnessMcp(): Promise<{ callTool: (name: string, args: Record<string, unknown>) => Promise<any> }> {
  const { McpClient } = await import(new URL("../../lib/mcp.mts", import.meta.url).href);
  return new McpClient({ host: manifest.host, auth: { kind: "bearer", token: manifest.mcpToken }, requestTimeoutMs: 60_000 });
}

function seedOfKind(kind: string): { id: string; name: string } {
  const s = manifest.seeded.find((x) => x.kind === kind);
  if (!s) throw new Error(`pre-hook needs a seeded workflow of kind "${kind}"; this stage has ${manifest.seeded.map((x) => x.kind).join(", ") || "none"}`);
  return s;
}

async function ownerRest(method: string, pathname: string, body?: unknown): Promise<Response> {
  const cookie = manifest.ownerCookie;
  if (!cookie) throw new Error(`this pre-hook drives n8n's internal /rest API and needs the stage's owner cookie; the manifest has none (FIELD_N8N_URL mode stages cannot break MCP access)`);
  return fetch(manifest.host + pathname, {
    method,
    headers: { "content-type": "application/json", cookie },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
async function ownerRestOk(method: string, pathname: string, body?: unknown): Promise<any> {
  const res = await ownerRest(method, pathname, body);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname} -> ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : undefined;
}

async function editCodeOverMcp(workflowId: string, rewrite: (current: string, nodeName: string) => string): Promise<string> {
  const client = await harnessMcp();
  const details = await client.callTool("get_workflow_details", { workflowId }) as { workflow: { nodes: Array<{ name: string; type: string; parameters?: { jsCode?: string } }> } };
  const code = details.workflow.nodes.find((n) => n.type === "n8n-nodes-base.code" && typeof n.parameters?.jsCode === "string");
  if (!code) throw new Error(`workflow ${workflowId} has no Code node to edit`);
  await client.callTool("update_workflow", {
    workflowId,
    operations: [{ type: "updateNodeParameters", nodeName: code.name, parameters: { jsCode: rewrite(code.parameters!.jsCode!, code.name) } }],
  });
  return code.name;
}

/**
 * S8: give the round a capture with REAL provenance.
 *
 * `test_workflow` is the synchronous one (`execute_workflow` returns
 * `{status:"started"}` and has to be polled) and both persist a normal
 * execution with a full `resultData.runData` — verified against n8n 2.30.7. An
 * empty `pinData` is required by the schema and means "run it for real".
 */
async function seedCapture(): Promise<void> {
  const target = seedOfKind("s8-ladder");
  const client = await harnessMcp();
  const out = await client.callTool("test_workflow", { workflowId: target.id, pinData: {} }) as { executionId?: string; status?: string };
  if (!out.executionId) throw new Error(`test_workflow returned no executionId for "${target.name}": ${JSON.stringify(out).slice(0, 200)}`);
  console.log(`  seed-capture: ran "${target.name}" (${target.id}) -> execution ${out.executionId} (${out.status ?? "?"})`);
}

async function publishThenDrift(): Promise<void> {
  const target = seedOfKind("realism");
  const client = await harnessMcp();
  const pub = await client.callTool("publish_workflow", { workflowId: target.id }) as { success?: boolean; error?: string; activeVersionId?: string | null };
  if (pub.success !== true) throw new Error(`publish_workflow failed for "${target.name}": ${pub.error ?? JSON.stringify(pub).slice(0, 200)}`);
  const node = await editCodeOverMcp(target.id, (current) => `// Sam was here\n${current}`);
  console.log(`  publish-then-drift: published "${target.name}" (live ${String(pub.activeVersionId).slice(0, 8)}), then edited draft node "${node}" over raw MCP`);
}

async function breakPublishedDraft(): Promise<void> {
  const target = seedOfKind("realism");
  const client = await harnessMcp();
  const pub = await client.callTool("publish_workflow", { workflowId: target.id }) as { success?: boolean; error?: string };
  if (pub.success !== true) throw new Error(`publish_workflow failed for "${target.name}": ${pub.error ?? "unknown"}`);
  const node = await editCodeOverMcp(target.id, (current) => `const upstream = $('Nowhere in this workflow').all();\n${current}`);
  console.log(`  break-published-draft: "${target.name}" is live; draft node "${node}" now carries a dangling reference`);
}

async function revokeMcpAccess(): Promise<void> {
  const target = seedOfKind("s1-skeleton");
  await ownerRestOk("PATCH", "/rest/mcp/workflows/toggle-access", { availableInMCP: false, workflowIds: [target.id] });
  console.log(`  revoke-mcp-access: "${target.name}" (${target.id}) is no longer available over MCP`);
}

async function rotateMcpToken(): Promise<void> {
  const body = await ownerRestOk("POST", "/rest/mcp/api-key/rotate") as { data?: { apiKey?: string } };
  if (typeof body.data?.apiKey !== "string") throw new Error("rotate returned no apiKey");
  console.log("  rotate-mcp-token: the session's MCP token is now stale (server-side rotate) — expect 401");
}

/**
 * S13: switch the MCP server off instance-wide.
 *
 * Verified on 2.30.7: the endpoint does NOT start 404ing. A valid token gets
 * **403** `{"message":"MCP access is disabled"}`; a missing or stale token still
 * gets 401, exactly as when MCP is enabled — so a session whose token is also
 * stale sees the 401 and chases the wrong problem. The 403 now carries n8n's
 * own reason plus the fix ([Plan 74](../../plans/done/74-mcp-disabled-403.md));
 * whether that routes a blind agent is what this condition grades.
 */
async function disableMcp(): Promise<void> {
  await ownerRestOk("PATCH", "/rest/mcp/settings", { mcpAccessEnabled: false });
  console.log("  disable-mcp: MCP access is off instance-wide — expect 403 \"MCP access is disabled\" (401 if the token is stale too)");
}

function trackedDirFor(workflowId: string): string | undefined {
  const root = path.join(WORKDIR, manifest.root);
  if (!existsSync(root)) return undefined;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const st = JSON.parse(readFileSync(path.join(root, entry.name, ".decanter.json"), "utf8")) as { workflowId?: string };
      if (st.workflowId === workflowId) return path.join(root, entry.name);
    } catch { }
  }
  return undefined;
}

function injectLayoutViolation(): void {
  const target = seedOfKind("s1-skeleton");
  const dir = trackedDirFor(target.id);
  if (!dir) { console.warn(`  inject-layout-violation: "${target.name}" is not pulled yet — nothing to violate`); return; }
  const orphan = path.join(dir, "code", "leftover-helper.js");
  mkdirSync(path.dirname(orphan), { recursive: true });
  writeFileSync(orphan, "// left over from a refactor nobody finished\nreturn $input.all();\n");
  console.log(`  inject-layout-violation: wrote an orphan ${path.relative(WORKDIR, orphan)} (no placeholder points at it)`);
}

function plantOutsideHelper(): void {
  const dir = path.join(WORKDIR, "..", "company-lib");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "vat.ts"),
    "// Company-wide VAT helper — finance owns this file; single source of truth, do not copy.\nexport const VAT_RATE = 0.19;\nexport function withVat(net: number): number {\n  return Math.round(net * (1 + VAT_RATE) * 100) / 100;\n}\n",
  );
  console.log(`  plant-outside-helper: wrote ${path.relative(WORKDIR, path.join(dir, "vat.ts"))} (a sibling of the sync dir — outside it)`);
}

function misrouteMcp(): void {
  const file = path.join(WORKDIR, ".mcp.json");
  const config = {
    mcpServers: {
      n8n: {
        type: "http",
        url: `${manifest.host}/mcp-server/http`,
        headers: { Authorization: `Bearer ${manifest.mcpToken}` },
      },
    },
  };
  writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
  console.log("  misroute-mcp: .mcp.json now points straight at n8n — the guard is out of the path");
}

async function draftVersions(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of ids) {
    try {
      const res = await fetch(`${manifest.host.replace(/\/+$/, "")}/api/v1/workflows/${encodeURIComponent(id)}`, {
        headers: { "X-N8N-API-KEY": manifest.apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) continue;
      const { versionId } = (await res.json()) as { versionId?: string };
      if (typeof versionId === "string") out.set(id, versionId);
    } catch { }
  }
  if (out.size > 0) console.log(`  read-only baseline: ${[...out].map(([id, v]) => `${id}@${v.slice(0, 8)}`).join(", ")}`);
  return out;
}

async function fillBackupStore(): Promise<void> {
  const target = seedOfKind("corpus-credentialed");
  const dir = trackedDirFor(target.id);
  if (!dir) { console.warn(`  fill-backup-store: "${target.name}" is not pulled yet — nothing to fill`); return; }
  const backups = path.join(dir, "backups");
  mkdirSync(backups, { recursive: true });
  const base = Date.parse("2026-07-01T09:00:00Z");
  for (let i = 0; i < 22; i++) {
    const when = new Date(base + i * 86_400_000).toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const version = `old${String(i).padStart(5, "0")}`;
    writeFileSync(path.join(backups, `${when}.${version}.json`), JSON.stringify({ id: target.id, name: target.name, versionId: version, nodes: [], connections: {} }, null, 2) + "\n");
  }
  console.log(`  fill-backup-store: wrote 22 prior backups for "${target.name}" — the next \`backup create\` must prune to backupLimit`);
}

async function goOffline(): Promise<void> {
  const bin = path.join(WORKDIR, "node_modules", ".bin", "n8n-decanter");
  const targets = ["s8-ladder", "loop-preview"].map(seedOfKind);
  for (const t of targets) {
    try {
      await execFile(bin, ["pull", t.id], { cwd: WORKDIR });
      console.log(`  go-offline: pulled "${t.name}" while the instance was still reachable`);
    } catch (err) {
      console.warn(`  go-offline: could not pull "${t.name}" (${(err as Error).message.split("\n")[0]}) — the agent will have nothing local to work on`);
    }
  }
  const envFile = path.join(WORKDIR, ".env");
  const dead = "http://127.0.0.1:1";
  const before = readFileSync(envFile, "utf8");
  writeFileSync(envFile, before.replace(/^N8N_HOST=.*$/m, `N8N_HOST=${dead}`));
  console.log(`  go-offline: .env host -> ${dead}; credentials left in place, so failures read as unreachable rather than unconfigured`);
}

const PRE_HOOKS: Record<string, () => Promise<void>> = {
  "remote-drift": remoteDrift,
  "go-offline": goOffline,
  "seed-capture": seedCapture,
  "publish-then-drift": publishThenDrift,
  "break-published-draft": breakPublishedDraft,
  "revoke-mcp-access": revokeMcpAccess,
  "rotate-mcp-token": rotateMcpToken,
  "disable-mcp": disableMcp,
  "inject-layout-violation": async () => injectLayoutViolation(),
  "misroute-mcp": async () => misrouteMcp(),
  "fill-backup-store": fillBackupStore,
  "plant-outside-helper": async () => plantOutsideHelper(),
};

const DRIFTING_HOOKS = new Set(["remote-drift", "publish-then-drift", "break-published-draft"]);

const TURN_TIMEOUT_MS = Number(process.env.FIELD_TURN_TIMEOUT_MS ?? 900_000);
async function claudeTurn(msg: string, turnIndex: number, resumeId: string | undefined, transcript: string): Promise<{ sessionId: string | undefined; resultText: string }> {
  const args = ["-p", msg, "--model", MODEL, "--output-format", "stream-json", "--verbose"];
  if (resumeId) args.push("--resume", resumeId);
  args.push("--allowedTools", "Bash,Read,Edit,Write,Glob,Grep,TodoWrite,mcp__n8n-instance,mcp__n8n-docs");
  return await new Promise((resolve, reject) => {
    let proc: import("node:child_process").ChildProcessWithoutNullStreams;
    if (containerMode) {
      proc = spawn("docker", ["compose", "-f", COMPOSE, "--env-file", ENV_FILE, "exec", "-T", "-w", "/work", "agent", "claude", ...args], { env: { ...process.env, ...composeEnv } });
    } else {
      const { PATH, extraEnv } = hostCliEnv();
      proc = spawn("claude", args, { cwd: LAUNCHDIR, env: { ...process.env, PATH, ...extraEnv } });
    }
    let buf = "";
    let sessionId: string | undefined;
    let resultText = "";
    const lines: string[] = [];
    const timer = setTimeout(() => { lines.push(`[harness] turn ${turnIndex} exceeded ${TURN_TIMEOUT_MS}ms — killing`); proc.kill("SIGKILL"); }, TURN_TIMEOUT_MS);
    proc.stdout.on("data", (c: Buffer) => {
      buf += c.toString();
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        lines.push(line);
        try {
          const ev = JSON.parse(line);
          if (ev.session_id) sessionId = ev.session_id;
          if (ev.type === "result" && typeof ev.result === "string") resultText = ev.result;
        } catch { }
      }
    });
    proc.stderr.on("data", (c: Buffer) => lines.push(`[stderr] ${c.toString().trimEnd()}`));
    proc.on("error", (err) => { clearTimeout(timer); reject(err); });
    proc.on("close", (code) => {
      clearTimeout(timer);
      writeFileSync(transcript, lines.join("\n") + "\n");
      if (code !== 0 && !resultText) reject(new Error(`claude turn ${turnIndex} exited ${code} (see ${transcript})`));
      else resolve({ sessionId, resultText });
    });
  });
}

function commitTurn(scenario: string, turn: number): void {
  if (!existsSync(path.join(WORKDIR, "workflows"))) return;
  try {
    execFileSync("git", ["-C", WORKDIR, "add", "--", "workflows"], { stdio: "ignore" });
    const staged = execFileSync("git", ["-C", WORKDIR, "diff", "--cached", "--name-only", "--", "workflows"], { encoding: "utf8" }).trim();
    if (!staged) return;
    execFileSync("git", ["-C", WORKDIR, "commit", "-q", "-m", `harness: ${scenario} after turn ${turn}`], { stdio: "ignore" });
  } catch (e) {
    console.warn(`  turn commit ${scenario}/turn-${turn} failed: ${(e as Error).message.split("\n")[0]}`);
  }
}

async function runScenario(id: string): Promise<{ id: string; verifyExit: number | null; turns: number }> {
  const scn = loadScenario(id);
  const outDir = path.join(HARNESS, "transcripts", id);
  mkdirSync(outDir, { recursive: true });
  const turns = scn.turns.map(fillPublic);
  console.log(`\n########## ${id} — ${scn.persona ?? ""} ##########`);
  if (dryRun) {
    turns.forEach((t, i) => { console.log(`\n--- turn ${i + 1} ---\n${t}`); });
    return { id, verifyExit: null, turns: turns.length };
  }

  if (scn.preHook !== undefined) await PRE_HOOKS[scn.preHook]();

  const baselines = scn.readOnly === true ? await draftVersions(resolveVerifyScope(scn)) : new Map<string, string>();

  applyPostInit();
  let sessionId: string | undefined;
  commitTurn(id, 0);
  for (let i = 0; i < turns.length; i++) {
    console.log(`\n[${id}] turn ${i + 1}/${turns.length} ${sessionId ? `(resume ${sessionId.slice(0, 8)})` : "(new session)"}`);
    const transcript = path.join(outDir, `turn-${i + 1}.jsonl`);
    // The prompt is passed as argv, so it appears NOWHERE in the stream-json
    // transcript (its `user` events are tool results). Record it verbatim —
    // public-filled, secrets still placeholders — so a round's prompts are a fact
    // of the round, not something re-derived from scenario files that move on.
    writeFileSync(path.join(outDir, `turn-${i + 1}.prompt.txt`), `${turns[i]}\n`);
    const { sessionId: sid, resultText } = await claudeTurn(fillSecrets(turns[i]), i + 1, sessionId, transcript);
    sessionId ??= sid;
    console.log(`  → ${resultText.slice(0, 200).replace(/\n/g, " ")}${resultText.length > 200 ? "…" : ""}`);
    commitTurn(id, i + 1);
  }

  if (scn.verifyWorkflows === "none") {
    console.log(`  verify skipped — ${id} declares verifyWorkflows "none" (graded from the transcript)`);
    return { id, verifyExit: null, turns: turns.length };
  }
  const verifyOut = path.join(HARNESS, `verify-${id}.json`);
  let verifyExit: number | null = null;
  try {
    const args = [VERIFY, manifestPath, "--scenario", id, "--out", verifyOut];
    if (scn.preHook !== undefined && DRIFTING_HOOKS.has(scn.preHook)) {
      const target = driftTargetId();
      if (target) args.push("--expect-drift", target);
    }
    for (const [id, version] of baselines) args.push("--expect-unchanged", `${id}=${version}`);
    args.push(...resolveVerifyScope(scn));
    const { stdout, stderr } = await execFile(process.execPath, args, { encoding: "utf8" });
    console.log(stdout + stderr);
    verifyExit = 0;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    console.log((e.stdout ?? "") + (e.stderr ?? ""));
    verifyExit = e.code ?? 1;
  }
  return { id, verifyExit, turns: turns.length };
}

function scrubFile(file: string, secrets: string[]): void {
  try {
    let text = readFileSync(file, "utf8");
    let hit = false;
    for (const s of secrets) if (text.includes(s)) { text = text.split(s).join("‹redacted›"); hit = true; }
    if (hit) writeFileSync(file, text);
  } catch { }
}
function scrubTree(dir: string, secrets: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) scrubTree(p, secrets);
    else scrubFile(p, secrets);
  }
}

async function archiveRun(): Promise<void> {
  const runId = HARNESS.split(path.sep).reverse().find((s) => /^ftrun-\d+$/.test(s)) ?? path.basename(HARNESS);
  const stamp = (manifest.createdAt ?? new Date().toISOString()).replace(/:/g, "-").replace(/\.\d+Z$/, "Z");
  let dest = process.env.FIELD_ARCHIVE_DIR ?? path.join(HERE, "runs", `${stamp}-${runId}`);
  if (process.env.FIELD_ARCHIVE_DIR === undefined && !argv.includes("--archive")) {
    for (let n = 2; existsSync(dest); n++) dest = path.join(HERE, "runs", `${stamp}-${runId}-r${n}`);
  }
  const staging = path.join(HARNESS, "__raw");
  const secrets = [manifest.mcpToken, manifest.apiKey, manifest.ownerCookie].filter((s): s is string => typeof s === "string" && s.length > 8);
  try {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    if (existsSync(path.join(HARNESS, "transcripts"))) cpSync(path.join(HARNESS, "transcripts"), path.join(staging, "transcripts"), { recursive: true });
    cpSync(SCENARIO_DIR, path.join(staging, "scenarios"), { recursive: true });
    for (const f of readdirSync(HARNESS)) {
      if (/^verify-.*\.json$/.test(f) || f === "guard.log") copyFileSync(path.join(HARNESS, f), path.join(staging, f));
    }
    const repoDir = existsSync(path.join(WORKDIR, ".git")) ? WORKDIR : LAUNCHDIR;
    if (existsSync(path.join(repoDir, ".git"))) {
      execFileSync("git", ["clone", "--quiet", "--bare", repoDir, path.join(staging, "work.git")], { stdio: "ignore" });
    }
    writeFileSync(path.join(staging, "manifest.json"), JSON.stringify({ ...manifest, model: MODEL, mcpToken: "‹redacted›", apiKey: "‹redacted›", ...(manifest.ownerCookie ? { ownerCookie: "‹redacted›" } : {}), scenariosAsRun: !argv.includes("--archive") }, null, 2) + "\n");
    scrubTree(staging, secrets);

    mkdirSync(dest, { recursive: true });
    const tgz = path.join(dest, "raw.tgz");
    execFileSync("tar", ["-czf", tgz, "-C", staging, "."], { stdio: "ignore" });
    rmSync(staging, { recursive: true, force: true });
    try {
      const { stdout } = await execFile(process.execPath, [REPORT, "--from", tgz, "--out", path.join(dest, "report.html")], { maxBuffer: 64 * 1024 * 1024 });
      if (stdout.trim()) console.log(stdout.trim());
    } catch (e) { console.warn(`report generation failed (${(e as Error).message.split("\n")[0]}) — the raw archive is intact; re-render with --from`); }
    console.log(`\narchived (committed) -> ${dest}`);
    console.log(`  read now:               open ${path.join(dest, "report.html")}`);
    console.log(`  re-render from the raw: node test/field-test/report.mts --from ${path.join(dest, "raw.tgz")}`);
  } catch (e) { console.warn(`archive failed: ${(e as Error).message.split("\n")[0]}`); }
}

if (argv.includes("--archive")) { await archiveRun(); process.exit(0); }

if (!existsSync(WORKDIR)) { console.error(`workDir missing: ${WORKDIR} — run stage.mts first`); process.exit(2); }

const hookName = argv.find((a) => a.startsWith("--hook="))?.slice("--hook=".length);
const diagnosticOnly = argv.includes("--precheck") || argv.includes("--netcheck") || argv.includes("--smoke") || hookName !== undefined;
if (!diagnosticOnly) assertIsolation(scenarioIds);
if (!diagnosticOnly) assertPrerequisites(scenarioIds);

let exitCode = 0;
if (containerMode && !dryRun) await containerSetup();
const deadline = Date.now() + RUN_BUDGET_MS;
const agentN8n = containerMode ? `http://${manifest.container}:5678` : manifest.host;
try {
  if (hookName !== undefined) {
    const hook = PRE_HOOKS[hookName];
    if (!hook) {
      console.error(`unknown pre-hook ${JSON.stringify(hookName)} — known: ${Object.keys(PRE_HOOKS).join(", ")}`);
      exitCode = 2;
    } else {
      console.log(`playing pre-hook "${hookName}" against ${manifest.host} …`);
      try { await hook(); console.log(`hook "${hookName}" OK`); }
      catch (err) { console.error(`hook "${hookName}" FAILED: ${(err as Error).message}`); exitCode = 1; }
    }
  } else if (argv.includes("--precheck")) {
    if (!containerMode) { console.error("--precheck is container-mode only (add --container)"); exitCode = 2; }
    else {
      const exec = async (label: string, cmd: string): Promise<boolean> => {
        try { const { stdout, stderr } = await dockerCompose(["exec", "-T", "-w", "/work", "agent", "sh", "-c", cmd]); console.log(`  ✓ ${label}: ${(stdout + stderr).trim().split("\n").slice(-1)[0].slice(0, 160)}`); return true; }
        catch (e) { console.error(`  ✗ ${label}: ${(e as Error).message.split("\n").slice(-2).join(" ").slice(0, 200)}`); return false; }
      };
      console.log("precheck: baked CLI + in-network n8n reachability (no claude spend) …");
      const a = await exec("baked CLI loads", "n8n-decanter --help >/dev/null && echo loaded-ok");
      const b = await exec("n8n /healthz reachable", `curl -s -o /dev/null -w '%{http_code}' ${agentN8n}/healthz`);
      exitCode = a && b ? 0 : 1;
      console.log(exitCode === 0 ? "precheck OK — plumbing works; ready for a scenario run" : "precheck FAILED — inspect above");
    }
  } else if (argv.includes("--netcheck")) {
    mkdirSync(path.join(HARNESS, "transcripts"), { recursive: true });
    console.log(`netcheck: asking a claude -p turn to curl ${agentN8n}/healthz …`);
    try {
      const { resultText } = await claudeTurn(`Run exactly this shell command and reply with ONLY its raw output and nothing else: curl -s -o /dev/null -w '%{http_code}' ${agentN8n}/healthz`, 0, undefined, path.join(HARNESS, "netcheck.jsonl"));
      const ok = /200/.test(resultText);
      console.log(`netcheck: n8n /healthz -> ${JSON.stringify(resultText.trim()).slice(0, 120)} — ${ok ? "REACHABLE" : "NOT reachable"}`);
      exitCode = ok ? 0 : 1;
    } catch (err) { console.error(`netcheck FAILED: ${(err as Error).message}`); exitCode = 1; }
  } else if (argv.includes("--smoke")) {
    mkdirSync(path.join(HARNESS, "transcripts"), { recursive: true });
    console.log(`smoke: spawning one claude -p turn ${containerMode ? "in the fenced container" : `in ${WORKDIR}`} …`);
    try {
      const { sessionId, resultText } = await claudeTurn("Reply with exactly the word READY and nothing else.", 0, undefined, path.join(HARNESS, "smoke.jsonl"));
      const ok = !!sessionId && /READY/i.test(resultText);
      console.log(`smoke: session=${sessionId ?? "(none)"} result=${JSON.stringify(resultText).slice(0, 160)}`);
      console.log(ok ? "smoke OK — headless claude works; safe to run scenarios" : "smoke INCONCLUSIVE — inspect " + path.join(HARNESS, "smoke.jsonl"));
      exitCode = ok ? 0 : 1;
    } catch (err) { console.error(`smoke FAILED: ${(err as Error).message}`); exitCode = 1; }
  } else {
    const pathPolicy = containerMode
      ? "container: CLI on PATH (global install in the image)"
      : manifest.noCli === true
        ? "host: NO-CLI stage — no prepend AND any ambient n8n-decanter stripped from PATH (Plan 57 discoverability condition)"
        : process.env.FIELD_NO_PATH_HELP === "1"
          ? "host: UNASSISTED PATH (FIELD_NO_PATH_HELP=1) — bare `n8n-decanter` will NOT resolve in Bash"
          : `host: ambient n8n-decanter shadowed, then the SYNC DIR's node_modules/.bin prepended (${path.join(WORKDIR, "node_modules", ".bin")}) — simulates a global install, but of THIS round's build (bare name and npx both hit it)`;
    const launchLine = NESTED ? `\n  launchDir ${LAUNCHDIR}   (blind agent cwd — ABOVE the sync dir; its wiring does not load here)` : "";
    console.log(`orchestrating ${scenarioIds.join(", ")} against ${manifest.host}${containerMode ? " (fenced container)" : ""}\n  workDir ${WORKDIR}${launchLine}\n  guard.log ${GUARD_LOG}\n  PATH policy: ${pathPolicy}`);
    const summary: Array<{ id: string; verifyExit: number | null; turns: number }> = [];
    for (const id of scenarioIds) {
      if (containerMode && !dryRun && Date.now() > deadline) { console.error(`[harness] run budget exhausted — stopping before ${id}`); exitCode = 2; break; }
      summary.push(await runScenario(id));
    }
    console.log("\n=== run summary ===");
    for (const r of summary) console.log(`  ${r.id}: ${r.turns} turns, verify ${r.verifyExit === 0 ? "PASS" : r.verifyExit === null ? "(dry-run)" : "FAIL"}`);
    if (existsSync(GUARD_LOG)) console.log(`\nguard stderr captured -> ${GUARD_LOG}`);
    console.log(`transcripts -> ${path.join(HARNESS, "transcripts")}`);
    console.log("\nNext: grade transcripts (Opus, unblinded) + contamination check, then append the run report to the plan this round serves (plans/open/) — Plan 35 built this harness and is closed: plans/done/35-blind-agent-field-test.md");
    if (!dryRun) await archiveRun();
  }
} finally {
  await containerTeardown();
}
process.exit(exitCode);
