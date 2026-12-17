import { type Dirent, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { credentialFile } from "./git.mts";
import type { AuthMode, DecanterConfig } from "./types.mts";

export const ENV_FILE = ".env";

export const AUTH_MODE_ENV = "N8N_DECANTER_AUTH";

export function readAuthMode(raw: string | undefined): AuthMode {
  const value = (raw ?? "").trim();
  if (value === "" || value === "credentials") return "credentials";
  if (value === "upstream") return "upstream";
  throw new Error(`${AUTH_MODE_ENV}="${value}" is not a known auth mode — use "upstream" (a proxy in front of n8n attaches the credentials) or "credentials" (the default: decanter attaches them)`);
}

export const HOST_UNSET =
  "N8N_HOST must be set (via .env next to decanter.config.json or the environment)\n" +
  "  set it without prompts: n8n-decanter init . --host <host-url> --token <mcp-token>";

export function parseEnvFile(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!existsSync(file)) return values;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    values[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return values;
}

export function requireApiKey(config: DecanterConfig, verb: string): DecanterConfig {
  if (config.authMode === "upstream") return config;
  if (config.apiKey === "") {
    throw new Error(`\`${verb}\` uses the n8n public REST API (MCP does not cover it) — set N8N_API_KEY in .env next to decanter.config.json (n8n → Settings → n8n API)`);
  }
  return config;
}

export function loadEnv(dir: string): void {
  for (const [key, value] of Object.entries(parseEnvFile(credentialFile(dir, ENV_FILE)))) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export function resolveSearchStart(
  dirFlag?: string,
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): string {
  const envDir = env.N8N_DECANTER_DIR;
  const override = dirFlag !== undefined && dirFlag !== ""
    ? { value: dirFlag, source: "--dir" }
    : envDir !== undefined && envDir !== ""
      ? { value: envDir, source: "N8N_DECANTER_DIR" }
      : undefined;
  if (override === undefined) return path.resolve(cwd);
  const resolved = path.resolve(cwd, override.value);
  const stat = statSync(resolved, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isDirectory()) {
    throw new Error(
      `${override.source} ${override.value} is not a directory (resolved to ${resolved})\n` +
      "  it names the sync dir — the folder holding decanter.config.json — and relative paths\n" +
      "  resolve against the working directory, so a repo-relative value stays portable",
    );
  }
  return resolved;
}

export function findConfigBelow(start: string, maxDepth = 3, maxDirs = 400, maxMs = 250): string | undefined {
  const deadline = Date.now() + maxMs;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: start, depth: 0 }];
  let visited = 0;
  while (queue.length > 0) {
    if (visited >= maxDirs || Date.now() > deadline) return undefined;
    const { dir, depth } = queue.shift()!;
    visited++;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    // `!isDirectory()` rather than `isFile()`: a `Dirent` reports a SYMLINK as
    // neither, and loadConfig's own `existsSync` would happily follow one.
    if (dir !== start && entries.some((e) => e.name === "decanter.config.json" && !e.isDirectory())) return dir;
    if (depth >= maxDepth) continue;
    for (const entry of entries) {
      if (queue.length >= maxDirs) break;
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
  return undefined;
}

export function loadConfig(cwd: string = process.cwd(), { requireHost = true } = {}): DecanterConfig {
  let dir = path.resolve(cwd);
  for (;;) {
    const file = path.join(dir, "decanter.config.json");
    if (existsSync(file)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch (err) {
        throw new Error(`${file}: invalid JSON (${(err as Error).message})`);
      }
      const cfg = parsed as {
        root?: string;
        workflows?: string[];
        commitOnPush?: boolean;
        commitOnPull?: boolean;
        requestTimeoutMs?: number;
        n8nVersion?: string;
        dataTables?: boolean;
        liveMirror?: boolean;
        backupLimit?: number;
      };
      loadEnv(dir);
      const host = (process.env.N8N_HOST ?? "").replace(/\/+$/, "");
      const apiKey = process.env.N8N_API_KEY ?? "";
      const authMode = readAuthMode(process.env[AUTH_MODE_ENV]);
      if (requireHost && !host) {
        throw new Error(HOST_UNSET);
      }
      return {
        configDir: dir,
        root: path.resolve(dir, cfg.root ?? "./workflows"),
        workflows: cfg.workflows ?? [],
        commitOnPush: cfg.commitOnPush !== false,
        commitOnPull: cfg.commitOnPull !== false,
        requestTimeoutMs: typeof cfg.requestTimeoutMs === "number" && cfg.requestTimeoutMs > 0 ? cfg.requestTimeoutMs : 30_000,
        n8nVersion: typeof cfg.n8nVersion === "string" && cfg.n8nVersion !== "" ? cfg.n8nVersion : undefined,
        dataTables: cfg.dataTables !== false,
        liveMirror: cfg.liveMirror !== false,
        backupLimit: typeof cfg.backupLimit === "number" && cfg.backupLimit >= 0 ? Math.floor(cfg.backupLimit) : 20,
        host,
        apiKey,
        authMode,
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      const nested = findConfigBelow(path.resolve(cwd));
      if (nested !== undefined) {
        const rel = path.relative(path.resolve(cwd), nested) || ".";
        throw new Error(
          "decanter.config.json not found (searched from " + cwd + " upward)\n" +
          "  it is not missing — the sync dir sits BELOW the working directory: " + nested + "\n" +
          "  the search only walks up, so name the sync dir explicitly:\n" +
          "  n8n-decanter <verb> --dir=" + rel + "\n" +
          "  or set N8N_DECANTER_DIR=" + rel + " (agents: the `env` block of the decanter MCP server entry)",
        );
      }
      throw new Error(
        "decanter.config.json not found (searched from " + cwd + " upward)\n" +
        "  this is not a decanter sync dir yet — writing .env by hand is not enough; init also\n" +
        "  scaffolds the config, template, .gitignore and agent configs:\n" +
        "  n8n-decanter init . --host <host-url> --token <mcp-token>",
      );
    }
    dir = parent;
  }
}
