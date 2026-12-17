import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TMP = mkdtempSync(path.join(os.tmpdir(), "decanter-routehook-"));
after(() => rmSync(TMP, { recursive: true, force: true }));

const HOOK_SRC = path.join(PROJECT, "template/.claude/hooks/mcp-route-check.mjs.example");

const DIRECT = "https://n8n.example.com/mcp-server/http";
const LOOPBACK = "http://127.0.0.1:5680/mcp-server/http";

let seq = 0;
interface Case {
  base: string;
  dir: string;
  home: string;
}

function scaffold({ sync = "proj", git = true }: { sync?: string; git?: boolean } = {}): Case {
  const base = path.join(TMP, `case-${seq++}`);
  const dir = path.join(base, sync);
  const home = path.join(base, "home");
  mkdirSync(path.join(dir, ".claude", "hooks"), { recursive: true });
  mkdirSync(home, { recursive: true });
  copyFileSync(HOOK_SRC, path.join(dir, ".claude", "hooks", "mcp-route-check.mjs"));
  if (git) mkdirSync(path.join(dir, ".git"));
  return { base, dir, home };
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

function vscodeUserPath(home: string): string {
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "Code", "User", "mcp.json");
  return path.join(home, ".config", "Code", "User", "mcp.json");
}

function run(sync: string, home: string, cwd: string = sync): { code: number; out: string } {
  const hook = path.join(sync, ".claude", "hooks", "mcp-route-check.mjs");
  try {
    const out = execFileSync(process.execPath, [hook], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { code: 0, out };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { code: e.status ?? 1, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

describe("mcp-route-check hook", () => {
  it("still warns on a project-level direct route (regression)", () => {
    const { dir, home } = scaffold();
    writeJson(path.join(dir, ".mcp.json"), { mcpServers: { n8n: { url: DIRECT } } });
    const { code, out } = run(dir, home);
    assert.equal(code, 0, out);
    assert.match(out, /"n8n" in \.mcp\.json/);
    assert.match(out, /decanter guard/);
  });

  it("stays silent on the guard routes: stdio command and loopback url", () => {
    const { dir, home } = scaffold();
    writeJson(path.join(dir, ".mcp.json"), {
      mcpServers: { "n8n-instance": { command: "npx", args: ["--no-install", "n8n-decanter", "mcp", "connect"] } },
    });
    writeJson(path.join(dir, ".cursor/mcp.json"), { mcpServers: { n8n: { url: LOOPBACK } } });
    const { code, out } = run(dir, home);
    assert.equal(code, 0, out);
    assert.equal(out.trim(), "");
  });

  it("sees a user-scoped server in ~/.claude.json", () => {
    const { dir, home } = scaffold();
    writeJson(path.join(home, ".claude.json"), { mcpServers: { "global-n8n": { url: DIRECT } } });
    const { out } = run(dir, home);
    assert.match(out, /"global-n8n" in ~\/\.claude\.json/);
  });

  it("sees THIS project's entry inside ~/.claude.json, and ignores other projects'", () => {
    const { dir, home } = scaffold();
    // The hook resolves the sync dir from its own module path, which node
    // realpaths — key the map the same way so the test holds on macOS's
    // symlinked /tmp.
    const real = realpathSync(dir);
    writeJson(path.join(home, ".claude.json"), {
      projects: {
        [real]: { mcpServers: { "local-n8n": { url: DIRECT } } },
        "/somewhere/else": { mcpServers: { "other-n8n": { url: DIRECT } } },
      },
    });
    const { out } = run(real, home);
    assert.match(out, /"local-n8n" in ~\/\.claude\.json \(entry for this project\)/);
    assert.doesNotMatch(out, /other-n8n/);
  });

  it("sees Cursor's and VS Code's user-level configs", () => {
    const { dir, home } = scaffold();
    writeJson(path.join(home, ".cursor", "mcp.json"), { mcpServers: { cursor: { url: DIRECT } } });
    writeJson(vscodeUserPath(home), { servers: { vscode: { url: DIRECT } } });
    const { out } = run(dir, home);
    assert.match(out, /"cursor" in ~\/\.cursor\/mcp\.json/);
    assert.match(out, /"vscode" in /);
  });

  it("reads opencode's real shape (`mcp.<name>`) — globally and in the project", () => {
    const { dir, home } = scaffold();
    writeJson(path.join(home, ".config", "opencode", "opencode.json"), {
      mcp: { "global-oc": { type: "remote", url: DIRECT } },
    });
    writeJson(path.join(dir, "opencode.json"), {
      mcp: { "project-oc": { type: "remote", url: DIRECT } },
    });
    const { out } = run(dir, home);
    assert.match(out, /"global-oc" in ~\/\.config\/opencode\/opencode\.json/);
    assert.match(out, /"project-oc" in opencode\.json/);
  });

  it("leaves guard-routed user config alone", () => {
    const { dir, home } = scaffold();
    writeJson(path.join(home, ".claude.json"), { mcpServers: { n8n: { url: LOOPBACK } } });
    writeJson(path.join(home, ".config", "opencode", "opencode.json"), {
      mcp: { "n8n-instance": { type: "local", command: ["npx", "--no-install", "n8n-decanter", "mcp", "connect"] } },
    });
    const { code, out } = run(dir, home);
    assert.equal(code, 0, out);
    assert.equal(out.trim(), "");
  });

  it("survives junk config and always exits 0 — guidance, not a gate", () => {
    const { dir, home } = scaffold();
    writeFileSync(path.join(home, ".claude.json"), "not json");
    writeJson(path.join(dir, ".mcp.json"), { mcpServers: { n8n: { url: DIRECT } } });
    const { code, out } = run(dir, home);
    assert.equal(code, 0, out);
    assert.match(out, /"n8n" in \.mcp\.json/);
  });

  it("reads the sync dir's own config and proxy file when spawned elsewhere", () => {
    const { base, dir, home } = scaffold();
    writeJson(path.join(dir, ".mcp.json"), { mcpServers: { n8n: { url: DIRECT } } });
    writeJson(path.join(dir, ".decanter-proxy.json"), { url: "http://127.0.0.1:9999/mcp-server/http" });
    const elsewhere = path.join(base, "elsewhere");
    mkdirSync(elsewhere);
    writeJson(path.join(elsewhere, ".mcp.json"), { mcpServers: { "cwd-n8n": { url: DIRECT } } });
    const { code, out } = run(dir, home, elsewhere);
    assert.equal(code, 0, out);
    assert.match(out, /"n8n" in \.mcp\.json/);
    assert.doesNotMatch(out, /cwd-n8n/);
    assert.match(out, /127\.0\.0\.1:9999/);
  });

  it("scans ancestors up to the git root — and not past it", () => {
    const { base, dir, home } = scaffold({ sync: "repo/flows", git: false });
    const repo = path.join(base, "repo");
    writeFileSync(path.join(repo, ".git"), "gitdir: /elsewhere/.git/worktrees/repo\n");
    writeJson(path.join(repo, ".mcp.json"), { mcpServers: { "root-n8n": { url: DIRECT } } });
    writeJson(path.join(base, ".mcp.json"), { mcpServers: { "outside-n8n": { url: DIRECT } } });
    writeJson(path.join(dir, ".mcp.json"), { mcpServers: { "own-n8n": { url: DIRECT } } });
    const { code, out } = run(dir, home, repo);
    assert.equal(code, 0, out);
    assert.match(out, /"own-n8n" in \.mcp\.json/);
    assert.match(out, /"root-n8n" in \.\.\/\.mcp\.json/);
    assert.doesNotMatch(out, /outside-n8n/);
  });

  // Plan 81 task 8a: Claude Code keys `projects` by the canonical git root, so
  // a nested sync dir's entry sits under an ANCESTOR's path. The cwd here is
  // the SYNC DIR (Option A, the recommended shape) precisely because that is
  // where the old `projects[process.cwd()]` lookup missed — spawning from the
  // git root instead would let the pre-fix code pass this test by accident.
  it("matches an ancestor projects[] key, without matching a same-prefix sibling", () => {
    const { base, dir, home } = scaffold({ sync: "repo/foobar", git: false });
    const repo = realpathSync(path.join(base, "repo"));
    mkdirSync(path.join(repo, ".git"));
    writeJson(path.join(home, ".claude.json"), {
      projects: {
        [repo]: { mcpServers: { "repo-n8n": { url: DIRECT } } },
        [path.join(repo, "foo")]: { mcpServers: { "sibling-n8n": { url: DIRECT } } },
      },
    });
    const { code, out } = run(realpathSync(dir), home);
    assert.equal(code, 0, out);
    assert.match(out, /"repo-n8n" in ~\/\.claude\.json \(entry for this project\)/);
    assert.doesNotMatch(out, /sibling-n8n/);
  });

  it("ignores a relative or empty projects[] key instead of resolving it against cwd", () => {
    const { dir, home } = scaffold();
    writeJson(path.join(home, ".claude.json"), {
      projects: {
        "": { mcpServers: { "empty-key-n8n": { url: DIRECT } } },
        "relative/path": { mcpServers: { "relative-key-n8n": { url: DIRECT } } },
      },
    });
    const { code, out } = run(realpathSync(dir), home);
    assert.equal(code, 0, out);
    assert.equal(out.trim(), "");
  });

  it("names a user-level file once, even when the ancestor walk also reaches it", () => {
    const { base, dir, home } = scaffold({ sync: "home/flows", git: false });
    assert.equal(home, path.join(base, "home"));
    mkdirSync(path.join(home, ".git"));
    writeJson(path.join(home, ".cursor", "mcp.json"), { mcpServers: { "cursor-global": { url: DIRECT } } });
    // the hook compares `homedir()` against realpath-resolved scan dirs, so
    // hand it the realpath (macOS's symlinked /tmp would otherwise miss)
    const { code, out } = run(realpathSync(dir), realpathSync(home));
    assert.equal(code, 0, out);
    assert.match(out, /"cursor-global" in ~\/\.cursor\/mcp\.json/);
    assert.doesNotMatch(out, /\.\.\/\.cursor\/mcp\.json/);
    assert.equal(out.match(/cursor-global/g)?.length, 1);
  });
});
