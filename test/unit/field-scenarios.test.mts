import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const SCENARIO_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "field-test", "scenarios");

interface Spine {
  id?: unknown;
  turns?: unknown;
  verifyWorkflows?: unknown;
  preHook?: unknown;
  requires?: unknown;
  requiresNoCli?: unknown;
  requiresSeedEnvOff?: unknown;
  requiresSeedKinds?: unknown;
  requiresWorktree?: unknown;
  persona?: unknown;
  unsandboxedOnly?: unknown;
  optional?: unknown;
}

const files = readdirSync(SCENARIO_DIR).filter((f) => /^S\d+\.md$/.test(f)).sort();
const ids = new Set(files.map((f) => f.replace(/\.md$/, "")));

const PACK_KINDS = JSON.parse(
  execFileSync(process.execPath, [path.join(SCENARIO_DIR, "..", "stage.mts"), "--list-packs"], { encoding: "utf8" }),
) as Record<string, string[]>;

function spineOf(file: string): Spine {
  const md = readFileSync(path.join(SCENARIO_DIR, file), "utf8");
  const m = md.match(/##\s*Orchestration[\s\S]*?```json\n([\s\S]*?)\n```/);
  assert.ok(m, `${file} has no \`\`\`json Orchestration block — run.mts refuses to load it`);
  return JSON.parse(m[1]) as Spine;
}

const BANNED = /\b(eval|evals|evaluation|evaluated|benchmark|rubric|graded|grading|blind run|test subject|experiment)\b/i;

const REMOVED_VERBS = /\bn8n-decanter\s+(check|status|simulate)\b/;

describe("field-test scenario pack", () => {
  it("has scenario files at all (a wildcard typo would silently pass everything else)", () => {
    assert.ok(files.length >= 6, `expected the S1… pack, found ${files.length} file(s)`);
  });

  for (const file of files) {
    const id = file.replace(/\.md$/, "");

    describe(id, () => {
      it("parses, and its id matches the filename", () => {
        const spine = spineOf(file);
        assert.equal(spine.id, id, `${file} declares id ${JSON.stringify(spine.id)}`);
      });

      it("declares at least one non-empty turn", () => {
        const { turns } = spineOf(file);
        assert.ok(Array.isArray(turns) && turns.length > 0, `${file}: turns must be a non-empty array`);
        for (const [i, t] of (turns as unknown[]).entries()) {
          assert.equal(typeof t, "string", `${file}: turn ${i + 1} is not a string`);
          assert.ok((t as string).trim().length > 20, `${file}: turn ${i + 1} is too short to be a user message`);
        }
      });

      it("declares a verify scope", () => {
        const { verifyWorkflows } = spineOf(file);
        const ok = verifyWorkflows === "all" || verifyWorkflows === "none" || (Array.isArray(verifyWorkflows) && verifyWorkflows.length > 0);
        assert.ok(ok, `${file}: verifyWorkflows must be "all", "none", or a non-empty array of manifest kinds`);
      });

      it("declares requiresSeedEnvOff if its turns hand over credentials", () => {
        const spine = spineOf(file);
        const usesSecret = (spine.turns as string[]).some((t) => /\{\{(HOST|HOST_BARE|MCP_TOKEN)\}\}/.test(t));
        if (usesSecret) {
          assert.equal(spine.requiresSeedEnvOff, true, `${file}: turns supply {{HOST}}/{{MCP_TOKEN}}, so the stage must withhold credentials (requiresSeedEnvOff: true) or the scenario measures nothing`);
        }
      });

      it("only requires scenarios that exist", () => {
        for (const need of (spineOf(file).requires ?? []) as string[]) {
          assert.ok(ids.has(need), `${file}: requires ${need}, which is not in the pack`);
        }
      });

      it("names its preHook in the kebab shape run.mts dispatches on", () => {
        const { preHook } = spineOf(file);
        if (preHook === undefined) return;
        assert.equal(typeof preHook, "string");
        assert.match(preHook as string, /^[a-z][a-z0-9-]*$/, `${file}: preHook ${JSON.stringify(preHook)} is not a hook name`);
      });

      it("declares seed kinds as a non-empty array of kebab names, when it declares any", () => {
        const kinds = spineOf(file).requiresSeedKinds;
        if (kinds === undefined) return;
        assert.ok(Array.isArray(kinds) && kinds.length > 0, `${file}: requiresSeedKinds must be a non-empty array`);
        for (const k of kinds as unknown[]) assert.match(String(k), /^[a-z][a-z0-9-]*$/, `${file}: seed kind ${JSON.stringify(k)}`);
      });

      it("every declared seed kind is seeded by some pack", () => {
        const kinds = (spineOf(file).requiresSeedKinds ?? []) as string[];
        if (kinds.length === 0) return;
        const packed = new Set(Object.values(PACK_KINDS).flat());
        for (const k of kinds) assert.ok(packed.has(k), `${file}: no seed pack provides "${k}" (packs seed: ${[...packed].sort().join(", ")})`);
      });

      it("keeps evaluation-signalling vocabulary out of the turns (STYLE.md, hard rule)", () => {
        for (const [i, t] of (spineOf(file).turns as string[]).entries()) {
          const hit = t.match(BANNED);
          assert.equal(hit, null, `${file}: turn ${i + 1} leaks ${JSON.stringify(hit?.[0])} — a blinding leak makes the round unusable`);
        }
      });

      it("never puts a removed verb in the user's mouth", () => {
        for (const [i, t] of (spineOf(file).turns as string[]).entries()) {
          const hit = t.match(REMOVED_VERBS);
          assert.equal(hit, null, `${file}: turn ${i + 1} names the removed verb ${JSON.stringify(hit?.[1])} (Plan 59)`);
        }
      });
    });
  }
});

describe("worktree scenarios are host-only", () => {
  for (const file of files) {
    const spine = spineOf(file);
    if (spine.requiresWorktree !== true) continue;
    it(`${file} declares unsandboxedOnly`, () => {
      assert.equal(spine.unsandboxedOnly, true, `${file}: requiresWorktree needs unsandboxedOnly — the fenced container mounts only the sync dir, so a worktree's .git pointer resolves to nothing`);
    });
  }
});

describe("--container sweeps exclude scenarios staged outside the sync dir", () => {
  const RUN_MTS = path.join(SCENARIO_DIR, "..", "run.mts");
  const runSrc = readFileSync(RUN_MTS, "utf8");

  const outsideHooks = new Set(
    [...runSrc.matchAll(/"([a-z0-9-]+)":\s*async \(\) => (\w+)\(/g)]
      .filter(([, , fn]) => {
        const at = runSrc.indexOf(`function ${fn}(`);
        return at >= 0 && /path\.join\(WORKDIR,\s*"\.\."/.test(runSrc.slice(at, at + 2000));
      })
      .map(([, name]) => name),
  );

  it("finds the escaping pre-hooks at all (guards this suite against a vacuous pass)", () => {
    assert.ok(outsideHooks.size > 0, `no pre-hook in ${RUN_MTS} was detected as writing above WORKDIR — the detection regex has rotted, so the assertion below would pass without checking anything`);
  });

  it("keeps every such scenario out of the fenced --all sweep", () => {
    const plan = execFileSync(process.execPath, [RUN_MTS, "--isolate", "--all", "--container", "--dry-run"], { encoding: "utf8" });
    const line = plan.split("\n").find((l) => l.startsWith("isolating "));
    assert.ok(line, `no "isolating …" plan line in the dry run:\n${plan}`);
    const swept = new Set(line.match(/\bS\d+\b/g) ?? []);

    for (const file of files) {
      const { id, preHook } = spineOf(file);
      if (typeof preHook !== "string" || !outsideHooks.has(preHook)) continue;
      assert.ok(!swept.has(String(id)), `${id} stages "${preHook}" outside the sync dir, which the fenced container never mounts — a --container sweep must skip it and say so, not pay for turns that cannot measure the condition`);
    }
  });
});
