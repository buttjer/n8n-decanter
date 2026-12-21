import { execFile as execFileCb } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);
const SKILLS_REPO = process.env.FIELD_SKILLS_REPO ?? "https://github.com/n8n-io/skills";

export const SESSION_START_NUDGE = `
## n8n skills (auto-loaded)

This project uses n8n. When working with workflows, nodes, expressions, or the
n8n MCP tools, always start by loading the \`using-n8n-skills-official\`
meta-skill and follow its routing into the matching capability skill before
acting.
`;

export interface SkillsInstall {
  dest: string;
  count: number;
  found: boolean;
  license: string | null;
  fidelity: string;
}

function findSkillDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && e.name === "SKILL.md")) { out.push(dir); return; }
    for (const e of entries) {
      if (e.isDirectory() && e.name !== ".git" && e.name !== "node_modules") walk(path.join(dir, e.name));
    }
  };
  walk(root);
  return out;
}

export async function installSkillsPack(workDir: string): Promise<SkillsInstall> {
  const dest = path.join(workDir, ".claude", "skills");
  mkdirSync(dest, { recursive: true });
  const fidelity = "vendored skills/* only — no plugin hooks / SessionStart router / plugin: namespacing (see skills-install.mts header)";
  const tmp = mkdtempSync(path.join(os.tmpdir(), "n8n-skills-"));
  try {
    await execFile("git", ["clone", "--depth", "1", SKILLS_REPO, tmp], { encoding: "utf8" });
    const skillDirs = findSkillDirs(tmp);
    if (skillDirs.length === 0) {
      console.warn(`skills-install: cloned ${SKILLS_REPO} but found no SKILL.md — check the repo layout; leaving skills dir empty`);
      return { dest, count: 0, found: true, license: null, fidelity };
    }
    for (const src of skillDirs) cpSync(src, path.join(dest, path.basename(src)), { recursive: true });
    // Apache-2.0 attribution: keep the LICENSE alongside the vendored copies
    let license: string | null = null;
    for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt"]) {
      if (existsSync(path.join(tmp, name))) { copyFileSync(path.join(tmp, name), path.join(dest, name)); license = "Apache-2.0"; break; }
    }
    console.log(`skills-install: vendored ${skillDirs.length} skill(s) from ${SKILLS_REPO} -> ${dest}${license ? " (+ LICENSE)" : ""}`);
    return { dest, count: skillDirs.length, found: true, license, fidelity };
  } catch (err) {
    console.warn(`skills-install: could not clone ${SKILLS_REPO} (${(err as Error).message.split("\n")[0]}) — the field test will run WITHOUT the skills pack; note this in the report`);
    return { dest, count: 0, found: false, license: null, fidelity: "PACK ABSENT — clone failed" };
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
  }
}
