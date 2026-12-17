// Three upstream facts the printed commands depend on (verified 2026-07-24):
//   - Claude Code's `/plugin …` are IN-SESSION slash commands, not shell. The
//     shell equivalents are `claude plugin marketplace add <repo>` and
//     `claude plugin install <plugin>@<marketplace>`.
//   - Codex's ARE shell commands, but need Codex >= 0.142.0.
//   - `npx skills` is vercel-labs/skills, NOT an n8n artifact, and that route
//     ships no SessionStart router — which is why the scaffolded AGENTS.md
//     carries the `using-n8n-skills-official` routing cue instead.
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { style } from "./style.mts";
import type { Log } from "./types.mts";

export const SKILLS_REPO = "n8n-io/skills";
export const SKILLS_PLUGIN = "n8n-skills@n8n-io";
export const SKILLS_DOCS = "https://n8n-decanter.dev/docs/agents/n8n-skills/";

export type SkillsRoute = "claude-code" | "codex" | "skills-sh";

export type DetectedAgent = "claude-code" | "codex";

const ROUTE_LABEL: Record<SkillsRoute, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "skills-sh": "other agents (skills.sh)",
};

function onPath(bin: string, pathValue: string | undefined): boolean {
  if (pathValue === undefined || pathValue === "") return false;
  const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  return pathValue.split(path.delimiter).some((dir) => dir !== "" && exts.some((ext) => existsSync(path.join(dir, bin + ext))));
}

export function detectAgent(env: NodeJS.ProcessEnv = process.env, pathValue: string | undefined = process.env.PATH, homeDir: string = os.homedir()): DetectedAgent | null {
  if (env.CLAUDECODE !== undefined || env.CLAUDE_CODE_CHILD_SESSION !== undefined) return "claude-code";
  if (env.CODEX_HOME !== undefined || env.CODEX_SANDBOX !== undefined) return "codex";
  if (onPath("claude", pathValue)) return "claude-code";
  if (onPath("codex", pathValue)) return "codex";
  if (homeDir !== "" && existsSync(path.join(homeDir, ".claude"))) return "claude-code";
  if (homeDir !== "" && existsSync(path.join(homeDir, ".codex"))) return "codex";
  return null;
}

export function skillsCommands(route: SkillsRoute): string[][] {
  switch (route) {
    case "claude-code":
      return [
        ["claude", "plugin", "marketplace", "add", SKILLS_REPO],
        ["claude", "plugin", "install", SKILLS_PLUGIN],
      ];
    case "codex":
      return [
        ["codex", "plugin", "marketplace", "add", SKILLS_REPO],
        ["codex", "plugin", "add", SKILLS_PLUGIN],
      ];
    case "skills-sh":
      return [["npx", "skills", "add", SKILLS_REPO, "-y"]];
  }
}

export function activationHint(route: SkillsRoute): string {
  switch (route) {
    case "claude-code":
      return "then /reload-plugins (or restart Claude Code)";
    case "codex":
      return "then restart Codex and approve the plugin's hooks (needs Codex >= 0.142.0)";
    case "skills-sh":
      return "no plugin hooks on this route — the scaffolded AGENTS.md carries the routing cue it needs";
  }
}

export function routeOrder(detected: DetectedAgent | null): SkillsRoute[] {
  const rest: SkillsRoute[] = (["claude-code", "codex", "skills-sh"] as SkillsRoute[]).filter((r) => r !== detected);
  return detected !== null ? [detected, ...rest] : rest;
}

export function printSkillsRecommendation(detected: DetectedAgent | null, log: Log): void {
  log.info("");
  log.info(`${style.bold("Recommended:")} n8n's official skills pack (${SKILLS_REPO}) — it teaches your agent to`);
  log.info("build workflow structure over MCP while decanter keeps every Code node a file.");
  for (const route of routeOrder(detected)) {
    log.info(`  ${style.bold(ROUTE_LABEL[route])}${route === detected ? style.green(" (detected)") : ""}`);
    for (const argv of skillsCommands(route)) log.info(`    ${argv.join(" ")}`);
    log.info(style.dim(`    ${activationHint(route)}`));
  }
  log.info(style.dim(`  guide: ${SKILLS_DOCS}`));
}
