import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AUTH_MODE_ENV, findConfigBelow, parseEnvFile, readAuthMode } from "./config.mts";
import {
  AUTH_FILE,
  McpClient,
  type McpAuth,
  type McpAuthFile,
  openBrowserCommand,
  readAuthFile,
  runOAuthConsent,
  searchWorkflows,
  TokenRefreshError,
  writeAuthFile,
} from "./mcp.mts";
import { PROXY_STATE_FILE } from "./mcpserve.mts";
import { createPrompt, type Prompt } from "./prompt.mts";
import { detectAgent, printSkillsRecommendation } from "./skills.mts";
import { style } from "./style.mts";
import { classifyTemplateFile, MANIFEST_FILE, readManifest, writeManifest, type TemplateOutcome } from "./template.mts";
import type { Log } from "./types.mts";
import { sha256 } from "./util.mts";

export function normalizeHostInput(raw: string): string {
  const host = raw.trim();
  if (/^https?:\/\//i.test(host)) return host.replace(/\/+$/, "");
  const isLocal =
    /^(localhost|0\.0\.0\.0|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|\[::1\]|::1|[a-z0-9-]+\.local)(:\d+)?$/i.test(host);
  return ((isLocal ? "http://" : "https://") + host).replace(/\/+$/, "");
}

function readAuthFileTolerant(dir: string, log: Log): McpAuthFile | null {
  try {
    return readAuthFile(dir);
  } catch (err) {
    log.warn((err as Error).message);
    return null;
  }
}

export function packageRootFrom(startDir: string): string {
  let dir = path.resolve(startDir);
  for (;;) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(startDir);
    dir = parent;
  }
}

const PACKAGE_ROOT = packageRootFrom(path.dirname(fileURLToPath(import.meta.url)));
const TEMPLATE_DIR = path.join(PACKAGE_ROOT, "template");

export function cliVersion(): string {
  try {
    return (JSON.parse(readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const LOGO_ROWS = [
  "  ▄▖     ▌        ▗",
  "▛▌▙▌▛▌  ▛▌█▌▛▘▀▌▛▌▜▘█▌▛▘",
  "▌▌▙▌▌▌  ▙▌▙▖▙▖█▌▌▌▐▖▙▖▌",
];

export function printBanner(log: Log): void {
  const version = cliVersion();
  if (!process.stdout.isTTY) {
    log.info(`n8n-decanter v${version}`);
    return;
  }
  for (const row of LOGO_ROWS) console.log(style.brand(row.slice(0, 6)) + style.bold(row.slice(6)));
  console.log(style.dim(`n8n workflows ⇄ agentic code · v${version}`));
}

interface TemplateEntry {
  rel: string;
  srcPath: string;
  destPath: string;
  templateHash: string;
  targetHash?: string;
  outcome: TemplateOutcome;
}

function scanTemplate(srcDir: string, destDir: string, manifest: Record<string, string>, protect: Set<string>, extraSources: Array<{ rel: string; srcPath: string }> = []): TemplateEntry[] {
  const entries: TemplateEntry[] = [];
  const classify = (srcPath: string, materializedRel: string): void => {
    const destPath = path.join(destDir, materializedRel);
    if (protect.has(destPath)) return;
    const templateHash = sha256(readFileSync(srcPath, "utf8"));
    const exists = existsSync(destPath);
    const targetHash = exists ? sha256(readFileSync(destPath, "utf8")) : undefined;
    const manifestHash = manifest[materializedRel];
    entries.push({
      rel: materializedRel,
      srcPath,
      destPath,
      templateHash,
      targetHash,
      outcome: classifyTemplateFile({ exists, targetHash, templateHash, manifestHash }),
    });
  };
  const walk = (src: string, rel: string): void => {
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, entry.name);
      if (entry.isDirectory()) {
        walk(srcPath, path.join(rel, entry.name));
        continue;
      }
      const name = entry.name.endsWith(".example") && entry.name !== ".example"
        ? entry.name.slice(0, -".example".length)
        : entry.name;
      classify(srcPath, path.join(rel, name));
    }
  };
  walk(srcDir, "");
  for (const s of extraSources) classify(s.srcPath, s.rel);
  return entries;
}

function copyEntry(entry: TemplateEntry): void {
  mkdirSync(path.dirname(entry.destPath), { recursive: true });
  copyFileSync(entry.srcPath, entry.destPath);
}

const TEMPLATE_RENAMES: ReadonlyArray<{ from: string; to: string }> = [
  { from: path.join(".claude", "settings.local.json"), to: path.join(".claude", "settings.json") },
];

function migrateRenamedTemplateFiles(srcDir: string, destDir: string, manifest: Record<string, string>, force: boolean, log: Log): { skip: Set<string>; keep: Record<string, string> } {
  const skip = new Set<string>();
  const keep: Record<string, string> = {};
  for (const { from, to } of TEMPLATE_RENAMES) {
    const oldPath = path.join(destDir, from);
    if (!existsSync(oldPath)) continue;
    const newPath = path.join(destDir, to);
    const oldHash = sha256(readFileSync(oldPath, "utf8"));
    const templateSrc = path.join(srcDir, `${to}.example`);
    const templateHash = existsSync(templateSrc) ? sha256(readFileSync(templateSrc, "utf8")) : "";
    if (manifest[from] === undefined && oldHash !== templateHash) continue;
    if (existsSync(newPath) && !force) {
      keep[from] = manifest[from] ?? oldHash;
      log.warn(`${from} and ${to} both exist — the old file still applies (and its hooks fire twice); merge it into ${to} and delete it`);
      continue;
    }
    if (force && oldHash !== templateHash) {
      rmSync(oldPath);
      log.warn(`--force: removed ${from} (had local changes) — its content now lives at ${to}`);
    } else if (oldHash === templateHash || oldHash === manifest[from]) {
      rmSync(oldPath);
      log.info(`renamed ${from} -> ${to} — it holds shared project policy, so the local slot is yours again`);
    } else {
      skip.add(newPath);
      keep[from] = manifest[from] ?? oldHash;
      log.warn(`${from} has local edits, so ${to} was NOT scaffolded (both files' hooks would fire) — move your copy to ${to}, or delete it, then re-run init`);
    }
  }
  return { skip, keep };
}

export function projectRootAbove(dir: string): string | null {
  let current = path.resolve(dir);
  let pkgRoot: string | null = null;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return pkgRoot;
    if (existsSync(path.join(parent, ".git"))) return parent;
    if (pkgRoot === null && existsSync(path.join(parent, "package.json"))) pkgRoot = parent;
    current = parent;
  }
}

/**
 * The nested-sync-dir note (Plan 81), printed verbatim rather than pointed at:
 * the wiring `init` just wrote is loaded **only from the dir the agent starts
 * in** — `.mcp.json` is merged from every ancestor of that dir (so a nested one
 * is invisible from above) and `.claude/settings.json` is read from that dir
 * alone, no walk in either direction. Verified against Claude Code 2.1.234.
 *
 * Option A leads because it is the only shape with zero further config *and*
 * the only one in which the scaffolded permission globs stay anchored where
 * they were written. Option B is deliberately the long half: a root-hoisted MCP
 * entry needs BOTH the `N8N_DECANTER_DIR` pin (decanter's config search only
 * ever walks *up* from its cwd) and a command that resolves from the root —
 * which `npx --no-install n8n-decanter` does not: it looks in the *launch*
 * dir's `node_modules/.bin`, which under a local install is the sync dir
 * itself. And a hoisted permission list is worse than none: relative globs
 * re-anchor at the root, so a verbatim `Read(.env)`/`Edit(.env)` stops covering
 * the credentials file — hence every glob below carries the sync-dir prefix.
 */
export function nestedWiringNote(syncDir: string, projectRoot: string): string {
  const rel = path.relative(projectRoot, syncDir).split(path.sep).join("/");
  // Local install → the binary is not on the root's PATH; point at it
  // repo-relative (child_process resolves a command containing a separator
  // against the spawn cwd = the agent's root), because an ABSOLUTE path in a
  // committed root config is wrong on every other machine.
  const hasLocalBin = existsSync(path.join(syncDir, "node_modules", ".bin", "n8n-decanter"));
  const command = hasLocalBin ? `${rel}/node_modules/.bin/n8n-decanter` : "n8n-decanter";
  const commandNote = hasLocalBin
    ? `     The command is that path because decanter is installed inside the sync
     dir, not globally. Keep it repo-relative — an absolute path in a committed
     root config breaks for everyone else who clones.`
    : `     The bare command name assumes a global install (npm i -g n8n-decanter).
     If you instead run npm install inside the sync dir, nothing is on the
     root's PATH — use ${rel}/node_modules/.bin/n8n-decanter (repo-relative;
     an absolute path in a committed root config breaks for everyone else).`;
  return `
  This sync dir is nested inside ${projectRoot}. Agents load the wiring just
  scaffolded here only when they are STARTED here: .mcp.json is merged from
  every ancestor of the launch dir (so a nested one is invisible from above),
  and .claude/settings.json is read from the launch dir alone.

  ${style.bold("A. Recommended — start the agent in this dir:")}

       cd "${syncDir}" && claude        # or opencode, codex, …

     Everything just scaffolded then applies unchanged, with no further config.
     Its one cost: that project's own .claude/settings.json does not load then
     (its .mcp.json still does, via the ancestor walk).

  ${style.bold(`B. Or wire up ${projectRoot} by hand — both halves, or it still fails:`)}

     ${projectRoot}/.mcp.json — merge into the servers already there (the
     "n8n-docs" entry needs no dir, copy it over unchanged):

     {
       "mcpServers": {
         "n8n-instance": {
           "command": "${command}",
           "args": ["mcp", "connect"],
           "env": { "N8N_DECANTER_DIR": "${rel}" }
         }
       }
     }

     N8N_DECANTER_DIR is what makes decanter find this dir at all — its config
     search only walks UP from where it was started. It resolves against the
     agent's working dir, so keep it repo-relative.

${commandNote}

     ${projectRoot}/opencode.json — the same two halves:

     {
       "mcp": {
         "n8n-instance": {
           "type": "local",
           "command": ["${command}", "mcp", "connect"],
           "environment": { "N8N_DECANTER_DIR": "${rel}" }
         }
       }
     }

     ${projectRoot}/.claude/settings.json — hooks and permissions, every path
     and every relative glob prefixed with ${rel}:

     {
       "hooks": {
         "PostToolUse": [
           { "matcher": "Edit|Write|MultiEdit",
             "hooks": [{ "type": "command", "command": "node ${rel}/.claude/hooks/verify.mjs" }] },
           { "matcher": "mcp__n8n-instance__update_workflow",
             "hooks": [{ "type": "command", "command": "node ${rel}/.claude/hooks/rename-refs.mjs" }] }
         ],
         "SessionStart": [
           { "hooks": [{ "type": "command", "command": "node ${rel}/.claude/hooks/mcp-route-check.mjs" }] }
         ]
       },
       "permissions": {
         "deny": ["Read(${rel}/.env)", "Edit(${rel}/.env)", "Edit(**/.decanter.json)"]
       }
     }

     Those two .env rules are the sharp end: a relative glob anchors at the
     settings file that declares it, so copying Read(.env)/Edit(.env) up
     verbatim would guard the ROOT's .env and silently stop protecting
     ${rel}/.env — the credentials file. The allow list moves the same way:
     Edit(workflows/**) becomes Edit(${rel}/workflows/**), Edit(shared/**)
     becomes Edit(${rel}/shared/**). Everything else in
     ${rel}/.claude/settings.json names no path and moves across verbatim —
     copy it over too, the "push --force" Bash denies above all; the block
     above is short because only the PATHS need rewriting, not because the
     rest is optional.

     Do not reach for \${CLAUDE_PROJECT_DIR}: it expands to the agent's project
     root — the parent — so it reads as if it pointed here and never does.
`;
}

async function refreshTemplate(srcDir: string, destDir: string, { force, protect, version, extraSources }: { force: boolean; protect: Set<string>; version: string; extraSources?: Array<{ rel: string; srcPath: string }> }, log: Log): Promise<void> {
  const manifest = readManifest(destDir);
  const firstInit = !existsSync(path.join(destDir, MANIFEST_FILE));
  const { skip: renameSkips, keep: renameKeep } = migrateRenamedTemplateFiles(srcDir, destDir, manifest.files, force, log);
  const entries = scanTemplate(srcDir, destDir, manifest.files, new Set([...protect, ...renameSkips]), extraSources);
  const nextFiles: Record<string, string> = { ...renameKeep };

  if (force) {
    let anyExisting = false;
    for (const e of entries) {
      const changed = e.targetHash !== undefined && e.targetHash !== e.templateHash;
      if (e.targetHash !== undefined) anyExisting = true;
      copyEntry(e);
      nextFiles[e.rel] = e.templateHash;
      if (e.targetHash !== undefined) log.warn(`--force: overwrote ${e.rel} with the template version${changed ? " (had local changes)" : ""}`);
    }
    writeManifest(destDir, { version, files: nextFiles });
    log.info(anyExisting ? `reset template -> ${destDir}` : `copied template -> ${destDir}`);
    return;
  }

  const added: string[] = [];
  const pending: TemplateEntry[] = [];
  const modified: string[] = [];
  const conflicts: string[] = [];
  let uptodate = 0;

  for (const e of entries) {
    switch (e.outcome) {
      case "added":
        copyEntry(e);
        nextFiles[e.rel] = e.templateHash;
        added.push(e.rel);
        break;
      case "converged":
        nextFiles[e.rel] = e.templateHash;
        break;
      case "adopt":
        nextFiles[e.rel] = e.targetHash!;
        break;
      case "update":
        pending.push(e);
        nextFiles[e.rel] = manifest.files[e.rel]!;
        break;
      case "drift-modified":
        modified.push(e.rel);
        nextFiles[e.rel] = manifest.files[e.rel]!;
        break;
      case "drift-conflict":
        conflicts.push(e.rel);
        nextFiles[e.rel] = manifest.files[e.rel]!;
        break;
      case "uptodate":
        uptodate++;
        nextFiles[e.rel] = e.templateHash;
        break;
    }
  }

  if (!firstInit) for (const rel of added) log.info(`added ${rel} from the template`);

  if (pending.length > 0) {
    let apply = false;
    if (process.stdin.isTTY) {
      const rl = createPrompt();
      try {
        log.info(`${pending.length} template file(s) have newer versions and are unmodified locally:`);
        for (const e of pending) log.info(`  ${e.rel}`);
        apply = (await rl.question(`Update ${pending.length} pristine file(s) to the template version? [y/N] `)).trim().toLowerCase().startsWith("y");
      } finally {
        rl.close();
      }
    } else {
      log.warn(`${pending.length} pristine template file(s) have updates available — re-run init interactively or with --force to apply: ${pending.map((e) => e.rel).join(", ")}`);
    }
    if (apply) {
      for (const e of pending) {
        copyEntry(e);
        nextFiles[e.rel] = e.templateHash;
      }
      log.info(`updated ${pending.length} file(s) from the template`);
    }
  }

  if (modified.length > 0) log.warn(`left unchanged (modified locally): ${modified.join(", ")}`);
  if (conflicts.length > 0) log.warn(`left unchanged (changed in both the template and your copy — resolve manually or --force to reset): ${conflicts.join(", ")}`);

  writeManifest(destDir, { version, files: nextFiles });
  if (added.length === entries.length) log.info(`copied template -> ${destDir}`);
  else log.info(`template up to date (${uptodate} unchanged${added.length ? `, ${added.length} added` : ""})`);

  const agentFiles = [path.join(".claude", "settings.json"), ".mcp.json", "opencode.json"];
  if (agentFiles.some((f) => added.includes(f))) {
    const projectRoot = projectRootAbove(destDir);
    if (projectRoot === null) {
      log.info(style.dim("  restart your agent (or /reload) before working here — the MCP servers, permission rules and hooks just scaffolded load at agent STARTUP, so this session is still unconfigured"));
    } else {
      log.info(style.dim("  the MCP servers, permission rules and hooks just scaffolded load at agent STARTUP, from the dir the agent was STARTED in — so a restart makes them live only for an agent started in this dir. Started higher up, no restart ever loads them; use A or B below."));
      log.info(nestedWiringNote(destDir, projectRoot));
    }
  }
}

async function refuseNestedSyncDir(dir: string, flagDriven: boolean, log: Log): Promise<void> {
  const nested = findConfigBelow(dir);
  if (nested === undefined) return;
  const rel = path.relative(dir, nested) || ".";
  const advice =
    "  a sync dir already sits BELOW this directory: " + nested + "\n" +
    "  scaffolding here would put a SECOND one on top of a working setup\n" +
    "  to use the existing one from here, name it instead of re-initing:\n" +
    "  n8n-decanter <verb> --dir=" + rel + "\n" +
    "  or set N8N_DECANTER_DIR=" + rel + " (agents: the `env` block of the decanter MCP server entry)\n" +
    "  to set up a different sync dir, give init its own target: n8n-decanter init <dir>";
  if (!(process.stdin.isTTY === true) || flagDriven) {
    throw new Error("refusing to scaffold a sync dir here\n" + advice);
  }
  log.warn("a sync dir already exists at " + nested);
  log.info(advice);
  const rl = createPrompt();
  try {
    const answer = (await rl.question("scaffold a second sync dir in " + dir + " anyway? [y/N]: ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") throw new Error("init cancelled — nothing was written");
  } finally {
    rl.close();
  }
}

async function mintOAuthCredentials(dir: string, host: string, log: Log): Promise<McpAuthFile> {
  const { clientId, tokens } = await runOAuthConsent(host, { log, openBrowser: openBrowserCommand });
  const data: McpAuthFile = { host, clientId, refreshToken: tokens.refreshToken, accessToken: tokens.accessToken, accessTokenExpiresAt: tokens.accessTokenExpiresAt };
  writeAuthFile(dir, data);
  log.ok(`connected to ${host} via OAuth — credentials in ${AUTH_FILE} (gitignored)`);
  return data;
}

async function verifyMcpConnection(host: string, auth: McpAuth, log: Log): Promise<void> {
  const workflows = await searchWorkflows(new McpClient({ host, auth, requestTimeoutMs: 10_000 }));
  const available = workflows.filter((w) => w.availableInMCP).length;
  log.ok(`MCP connection verified — ${workflows.length} workflow${workflows.length === 1 ? "" : "s"} visible, ${available} available to pull`);
  if (available < workflows.length) {
    log.info(style.dim(`  workflows must be opted in per-workflow: n8n workflow card (⋯ menu) or workflow settings → "Available in MCP"`));
  }
}

export async function init(
  targetDir: string | undefined,
  { force = false, reauth = false, host: hostFlag, token: tokenFlag, apiKey: apiKeyFlag, auth: authFlag }: { force?: boolean; reauth?: boolean; host?: string; token?: string; apiKey?: string; auth?: string } = {},
  log: Log,
): Promise<void> {
  printBanner(log);
  const authMode = readAuthMode(authFlag);
  if (authMode === "upstream") {
    const conflicting = [tokenFlag !== undefined ? "--token" : "", apiKeyFlag !== undefined ? "--api-key" : "", reauth ? "--reauth" : ""].filter((f) => f !== "");
    if (conflicting.length > 0) {
      throw new Error(`--auth upstream means an upstream auth proxy attaches the credentials, so ${conflicting.join(" and ")} ${conflicting.length > 1 ? "have" : "has"} nothing to configure — drop ${conflicting.length > 1 ? "them" : "it"}, or drop --auth upstream`);
    }
  }
  const dir = path.resolve(targetDir ?? ".");
  await refuseNestedSyncDir(dir, hostFlag !== undefined || tokenFlag !== undefined || apiKeyFlag !== undefined || authFlag !== undefined, log);
  mkdirSync(dir, { recursive: true });
  const envFile = path.join(dir, ".env");
  const existing = parseEnvFile(envFile);
  let host = hostFlag !== undefined ? normalizeHostInput(hostFlag) : (existing.N8N_HOST ?? "");
  let apiKey = apiKeyFlag ?? existing.N8N_API_KEY ?? "";
  let mcpToken = tokenFlag ?? existing.N8N_MCP_TOKEN ?? "";
  const interactive = process.stdin.isTTY === true;
  const flagDriven = hostFlag !== undefined || tokenFlag !== undefined || apiKeyFlag !== undefined || authFlag !== undefined;
  const firstInit = !existsSync(path.join(dir, MANIFEST_FILE));
  let oauthOk = false;
  let rl: Prompt | undefined;
  const ask = async (q: string): Promise<string> => {
    rl ??= createPrompt();
    return (await rl.question(q)).trim();
  };
  try {
    if (host !== "") {
      log.info(hostFlag !== undefined ? `using --host ${host}` : `using existing .env host (${host})`);
    } else if (flagDriven) {
      throw new Error("host is required — pass --host <url> (e.g. --host http://localhost:5678)");
    } else {
      host = await ask("n8n host: ");
      if (!host) throw new Error("host is required");
      host = normalizeHostInput(host);
    }

    if (authMode === "upstream") {
      log.info(`auth mode: upstream — an auth proxy in front of ${host} attaches the n8n credentials; decanter will send none`);
      const carried = [existing.N8N_MCP_TOKEN ? "N8N_MCP_TOKEN" : "", existing.N8N_API_KEY ? "N8N_API_KEY" : "", existsSync(path.join(dir, AUTH_FILE)) ? AUTH_FILE : ""].filter((s) => s !== "");
      if (carried.length > 0) log.warn(`${carried.join(", ")} ${carried.length > 1 ? "are" : "is"} still present and now UNUSED — nothing sends ${carried.length > 1 ? "them" : "it"} while ${AUTH_MODE_ENV}=upstream (kept in case you switch back; safe to remove)`);
    } else {
      const auth = readAuthFileTolerant(dir, log);
      const reuseAuth = auth !== null && auth.host === host && !reauth;
      if (reauth) {
        if (mcpToken !== "") {
          throw new Error(
            `--reauth mints OAuth credentials, but an MCP token is set (${tokenFlag !== undefined ? "--token" : `N8N_MCP_TOKEN in ${envFile}`}) and always wins over them\n` +
              `  to move back to OAuth, remove N8N_MCP_TOKEN from ${envFile}, then: n8n-decanter init --reauth\n` +
              `  to replace the token instead: n8n-decanter init --token <mcp-token>`,
          );
        }
        if (!interactive) {
          throw new Error(
            "--reauth needs a terminal — the OAuth consent step opens a browser\n" +
              "  no browser (CI, a headless box, a coding agent)? mint an MCP token in n8n\n" +
              "  (Settings → MCP → API key) and pass it: n8n-decanter init --token <mcp-token>",
          );
        }
      }
      if (mcpToken !== "") {
        log.info(tokenFlag !== undefined ? "using the MCP token given on the command line" : "using existing MCP token from .env (N8N_MCP_TOKEN)");
      } else if (reuseAuth) {
        log.info(`using existing MCP OAuth credentials (${AUTH_FILE}) — re-consent with \`init --reauth\``);
        oauthOk = true;
      } else if (interactive) {
        if (reauth) log.info(`re-authorizing with ${host} — the existing ${AUTH_FILE} is replaced only if consent succeeds`);
        try {
          await mintOAuthCredentials(dir, host, log);
          oauthOk = true;
        } catch (err) {
          log.warn(`OAuth consent did not complete (${(err as Error).message})`);
          if (!flagDriven) mcpToken = await ask("paste an n8n MCP token (n8n → Settings → MCP → API key) [Enter to skip]: ");
        }
      } else if (!flagDriven) {
        mcpToken = await ask("n8n MCP token (n8n → Settings → MCP → API key) [Enter to skip]: ");
      }
      if (mcpToken === "" && !oauthOk) {
        log.warn("no MCP credentials yet — sync verbs (pull/push/watch/…) will not work until you re-run init with `--token <mcp-token>` (n8n → Settings → MCP → API key) or set N8N_MCP_TOKEN");
      }

      if (apiKey === "" && !flagDriven) {
        apiKey = await ask("n8n public API key (optional — executions/data-tables/backup) [Enter to skip]: ");
      }
    }
  } finally {
    rl?.close();
  }

  const envOut: Record<string, string> = { ...existing, N8N_HOST: host };
  if (apiKey !== "") envOut.N8N_API_KEY = apiKey;
  if (mcpToken !== "") envOut.N8N_MCP_TOKEN = mcpToken;
  if (authMode === "upstream") envOut[AUTH_MODE_ENV] = "upstream";
  const envText = Object.entries(envOut).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
  if (!existsSync(envFile) || readFileSync(envFile, "utf8") !== envText) {
    writeFileSync(envFile, envText);
    log.info(`wrote ${envFile}`);
  }

  const extraSources = [{ rel: "n8n-globals.d.ts", srcPath: path.join(PACKAGE_ROOT, "n8n-globals.d.ts") }];
  await refreshTemplate(TEMPLATE_DIR, dir, { force, protect: new Set([envFile]), version: cliVersion(), extraSources }, log);

  const configFile = path.join(dir, "decanter.config.json");
  if (!existsSync(configFile)) {
    writeFileSync(configFile, JSON.stringify({ root: "./workflows", workflows: [] }, null, 2) + "\n");
    log.info("wrote decanter.config.json — add your workflow ids to it");
  }

  const gitignoreFile = path.join(dir, ".gitignore");
  if (!existsSync(gitignoreFile)) {
    writeFileSync(gitignoreFile, `node_modules/\n.env\n${AUTH_FILE}\n${PROXY_STATE_FILE}\nworkflows/*/executions/\ndata-tables/\n`);
    log.info("wrote .gitignore");
  } else {
    const content = readFileSync(gitignoreFile, "utf8");
    const lines = content.split("\n").map((l) => l.trim());
    if (!lines.includes(".env")) log.warn(".gitignore exists but does not ignore .env — add it, the file holds credentials");
    const missing = [AUTH_FILE, PROXY_STATE_FILE].filter((f) => !lines.includes(f));
    if (missing.length > 0) {
      writeFileSync(gitignoreFile, `${content}${content.endsWith("\n") || content === "" ? "" : "\n"}${missing.join("\n")}\n`);
      log.info(`appended ${missing.join(" + ")} to .gitignore — credential-holding files`);
    }
  }

  const mcpEnv = mcpToken !== "" ? mcpToken : undefined;
  const mcpAuth: McpAuth | null = authMode === "upstream"
    ? { kind: "upstream" }
    : mcpEnv !== undefined
    ? { kind: "bearer" as const, token: mcpEnv }
    : (() => {
        const data = readAuthFileTolerant(dir, log);
        return data !== null && data.host === host ? { kind: "oauth" as const, file: path.join(dir, AUTH_FILE), data } : null;
      })();
  if (mcpAuth !== null) {
    try {
      await verifyMcpConnection(host, mcpAuth, log);
    } catch (err) {
      const spent = err instanceof TokenRefreshError && err.reason === "invalid_grant" && mcpEnv === undefined;
      if (!spent) {
        log.warn(`MCP check failed (${(err as Error).message.split("\n")[0]}) — credentials written anyway`);
      } else if (!interactive) {
        log.warn(`MCP check failed — the stored OAuth refresh token is spent or was revoked`);
        log.info("  re-authorize on a terminal: n8n-decanter init --reauth");
      } else {
        log.warn("the stored OAuth refresh token is spent or was revoked — n8n will not renew it");
        const rl2 = createPrompt();
        let yes: boolean;
        try {
          const answer = (await rl2.question(`re-authorize with ${host} in the browser now? [Y/n]: `)).trim().toLowerCase();
          yes = answer === "" || answer === "y" || answer === "yes";
        } finally {
          rl2.close();
        }
        if (!yes) {
          log.info("  skipped — when you are ready: n8n-decanter init --reauth");
        } else {
          try {
            const fresh = await mintOAuthCredentials(dir, host, log);
            await verifyMcpConnection(host, { kind: "oauth", file: path.join(dir, AUTH_FILE), data: fresh }, log);
          } catch (reErr) {
            log.warn(`re-authorization did not complete (${(reErr as Error).message.split("\n")[0]}) — retry with: n8n-decanter init --reauth`);
          }
        }
      }
    }
  }
  if (apiKey !== "" || authMode === "upstream") {
    try {
      const res = await fetch(`${host}/api/v1/workflows?limit=1`, {
        headers: { ...(authMode === "credentials" && { "X-N8N-API-KEY": apiKey }), accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) log.info(authMode === "upstream" ? `REST API reachable through the upstream auth proxy at ${host}` : `API key verified against ${host}`);
      else if (authMode === "upstream") log.warn(`REST API check failed (${res.status} ${res.statusText}) — the upstream auth proxy did not attach a working API key; the sync verbs may still work (they use MCP), but executions/data-tables/backup will not`);
      else log.warn(`API key check failed (${res.status} ${res.statusText}) — .env written anyway`);
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      const reason = e.name === "TimeoutError" ? "timed out after 10s" : e.cause?.code ?? e.message;
      log.warn(`could not reach ${host} (${reason}) — .env written anyway`);
    }
  }

  if (firstInit) printSkillsRecommendation(detectAgent(), log);
}
