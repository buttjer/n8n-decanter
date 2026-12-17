#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");

export const INTERNAL_VERBS = new Set(["help", "__complete"]);

export const NAMESPACE_PAGES: Record<string, string[]> = {
  node: ["node-run.md"],
  scenario: ["scenario.md"],
  backup: ["backup.md"],
  mcp: ["mcp-connect.md", "mcp-serve.md"],
};

export const SHARED_PAGES: Record<string, string> = {
  unpublish: "publish.md",
};

export const NON_VERB_PAGES = new Set(["overview.md"]);

export const VERB_LAST_EXEMPT = new Set([
  "docs/cli/overview.md::wf123 push",
  "n8n-decanter.mts::zsh completion",
  "n8n-decanter.mts::bash completion",
]);

export const DOC_LINK_EXEMPT = new Set<string>([
]);

export function parseSet(source: string, name: string): string[] {
  const m = source.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`));
  if (!m) throw new Error(`check-docs-surface: could not parse ${name} from n8n-decanter.mts`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

export function parseNamespaces(source: string): string[] {
  return [...source.matchAll(/const (\w+)_VERBS = new Set\(/g)]
    .map((m) => m[1])
    .filter((n) => n !== "REF")
    .map((n) => n.toLowerCase());
}

export type VerbModel = {
  userVerbs: string[];
  allTopVerbs: Set<string>;
  namespaces: string[];
};

export function buildVerbModel(cliSource: string): VerbModel {
  const allTop = parseSet(cliSource, "VERBS");
  return {
    userVerbs: allTop.filter((v) => !INTERNAL_VERBS.has(v)),
    allTopVerbs: new Set(allTop),
    namespaces: parseNamespaces(cliSource),
  };
}

export function expectedPagesForVerb(verb: string): string[] {
  if (verb in NAMESPACE_PAGES) return NAMESPACE_PAGES[verb];
  if (verb in SHARED_PAGES) return [SHARED_PAGES[verb]];
  return [`${verb}.md`];
}

export type Violation = { check: string; message: string };

export function checkMapConsistency(model: VerbModel): Violation[] {
  const out: Violation[] = [];
  for (const ns of model.namespaces) {
    if (!(ns in NAMESPACE_PAGES)) {
      out.push({
        check: "map",
        message: `namespace '${ns}' (from ${ns.toUpperCase()}_VERBS) has no NAMESPACE_PAGES entry — add one in scripts/check-docs-surface.mts`,
      });
    }
  }
  for (const verb of [...Object.keys(NAMESPACE_PAGES), ...Object.keys(SHARED_PAGES)]) {
    if (!model.allTopVerbs.has(verb)) {
      out.push({
        check: "map",
        message: `map entry '${verb}' is not a current verb — remove it from scripts/check-docs-surface.mts`,
      });
    }
  }
  return out;
}

export function checkVerbToPage(model: VerbModel, actualPages: Set<string>): Violation[] {
  const out: Violation[] = [];
  for (const verb of model.userVerbs) {
    for (const page of expectedPagesForVerb(verb)) {
      if (!actualPages.has(page)) {
        out.push({ check: "verb→page", message: `verb '${verb}' has no docs/cli/${page}` });
      }
    }
  }
  return out;
}

export function checkPageToVerb(model: VerbModel, actualPages: Set<string>): Violation[] {
  const claimed = new Set<string>(NON_VERB_PAGES);
  for (const verb of model.userVerbs) for (const p of expectedPagesForVerb(verb)) claimed.add(p);
  const out: Violation[] = [];
  for (const page of actualPages) {
    if (!claimed.has(page)) {
      out.push({
        check: "page→verb",
        message: `docs/cli/${page} maps to no live verb — orphan page (retired verb?); remove it`,
      });
    }
  }
  return out;
}

function codeSpans(line: string): string[] {
  return [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

export function readmeCommandsSection(readme: string): string {
  const lines = readme.split("\n");
  const start = lines.findIndex((l) => /^##\s+Commands\b/.test(l));
  if (start === -1) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

export function checkVerbInReadme(model: VerbModel, readme: string): Violation[] {
  const section = readmeCommandsSection(readme);
  const spans = section.split("\n").flatMap(codeSpans);
  const present = (verb: string) => spans.some((s) => s === verb || s.startsWith(`${verb} `));
  const out: Violation[] = [];
  for (const verb of model.userVerbs) {
    if (!present(verb)) {
      out.push({ check: "verb→README", message: `verb '${verb}' has no row in the README ## Commands table` });
    }
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function checkVerbInOverview(model: VerbModel, overview: string): Violation[] {
  const out: Violation[] = [];
  for (const verb of model.userVerbs) {
    const re = new RegExp(`n8n-decanter\\s+${escapeRegExp(verb)}(?![\\w-])`);
    if (!re.test(overview)) {
      out.push({ check: "verb→overview", message: `verb '${verb}' is not listed in docs/cli/overview.md` });
    }
  }
  return out;
}

function bareToken(t: string): string {
  return t.replace(/^[^A-Za-z0-9-]+/, "").replace(/[^A-Za-z0-9-]+$/, "").toLowerCase();
}

export type ScanInput = { file: string; text: string };

export function scanVerbLast(inputs: ScanInput[], model: VerbModel): Violation[] {
  const out: Violation[] = [];
  for (const { file, text } of inputs) {
    const lines = text.split("\n");
    for (let ln = 0; ln < lines.length; ln++) {
      const tokens = lines[ln].split(/\s+/);
      for (let i = 0; i < tokens.length - 2; i++) {
        if (bareToken(tokens[i]) !== "n8n-decanter") continue;
        if (/"n8n-decanter"/.test(tokens[i])) continue;
        const rawTok1 = tokens[i + 1];
        const tok1 = bareToken(rawTok1);
        const tok2 = bareToken(tokens[i + 2]);
        if (!model.allTopVerbs.has(tok2)) continue;
        if (rawTok1.startsWith("-")) continue;
        if (model.allTopVerbs.has(tok1)) continue;
        if (VERB_LAST_EXEMPT.has(`${file}::${tok1} ${tok2}`)) continue;
        out.push({
          check: "verb-last",
          message: `${file}:${ln + 1} — 'n8n-decanter ${tok1} ${tok2}' is verb-last (rejected as *unknown verb*); write it verb-first: 'n8n-decanter ${tok2} ${tok1}'`,
        });
      }
    }
  }
  return out;
}

export type SiteConfig = { site: string; base: string };

export function parseSiteConfig(astroConfigSource: string): SiteConfig | null {
  const grab = (envVar: string): string | null =>
    new RegExp(`process\\.env\\.${envVar}\\s*\\?\\?\\s*["']([^"']+)["']`).exec(astroConfigSource)?.[1] ?? null;
  const site = grab("SITE_URL");
  const base = grab("SITE_BASE");
  return site && base ? { site, base: base.replace(/\/$/, "") } : null;
}

function extractHrefs(text: string): { href: string; line: number }[] {
  const patterns = [
    /\]\(\s*([^)\s]+)/g,
    /^\s*\[[^\]]+\]:\s*(\S+)/gm,
    /href\s*=\s*["']([^"']+)["']/g,
  ];
  const out: { href: string; line: number }[] = [];
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      out.push({ href: m[1], line: text.slice(0, m.index).split("\n").length });
    }
  }
  return out;
}

export function scanDocLinks(inputs: ScanInput[], config: SiteConfig | null): Violation[] {
  if (!config) {
    return [
      {
        check: "doc-links",
        message:
          "website/astro.config.mjs — could not read the SITE_URL/SITE_BASE defaults, so the deploy-base scan did not run. Restore the `process.env.SITE_URL ?? \"…\"` form, or update parseSiteConfig() in scripts/check-docs-surface.mts.",
      },
    ];
  }
  let siteHost: string;
  try {
    siteHost = new URL(config.site).host.toLowerCase();
  } catch {
    return [
      {
        check: "doc-links",
        message: `website/astro.config.mjs — SITE_URL default '${config.site}' is not a URL, so the deploy-base scan cannot resolve the site's host.`,
      },
    ];
  }

  const out: Violation[] = [];
  for (const { file, text } of inputs) {
    for (const { href, line } of extractHrefs(text)) {
      if (DOC_LINK_EXEMPT.has(`${file}::${href}`)) continue;

      if (href === config.base || href.startsWith(`${config.base}/`)) {
        const stripped = href.slice(config.base.length) || "/";
        out.push({
          check: "doc-links",
          message: `${file}:${line} — '${href}' hardcodes the deploy base '${config.base}'; write '${stripped}' and let the build add it.`,
        });
        continue;
      }

      let host: string | null = null;
      try {
        host = /^[a-z][a-z0-9+.-]*:\/\//i.test(href) ? new URL(href).host.toLowerCase() : null;
      } catch {
        host = null;
      }
      if (host === siteHost) {
        out.push({
          check: "doc-links",
          message: `${file}:${line} — '${href}' hardcodes the deploy host '${siteHost}'; link within the site instead ('/docs/…'), and let the build add the base.`,
        });
      }
    }
  }
  return out;
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const rel = (p: string) => path.relative(REPO_ROOT, p);
const read = (p: string) => fs.readFileSync(p, "utf8");

function scanInputs(): ScanInput[] {
  const files = [
    ...walk(path.join(REPO_ROOT, "docs")).filter((f) => f.endsWith(".md")),
    ...walk(path.join(REPO_ROOT, "template")),
    path.join(REPO_ROOT, "n8n-decanter.mts"),
    ...walk(path.join(REPO_ROOT, "lib")).filter((f) => f.endsWith(".mts")),
  ];
  return files
    .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile())
    .map((f) => ({ file: rel(f), text: read(f) }));
}

function main(): number {
  const cliSource = read(path.join(REPO_ROOT, "n8n-decanter.mts"));
  const model = buildVerbModel(cliSource);
  const actualPages = new Set(
    fs
      .readdirSync(path.join(REPO_ROOT, "docs", "cli"))
      .filter((f) => f.endsWith(".md")),
  );
  const readme = read(path.join(REPO_ROOT, "README.md"));
  const overview = read(path.join(REPO_ROOT, "docs", "cli", "overview.md"));

  // Check 6 covers `docs/**` only. README.md is deliberately excluded: it is
  // read on github.com, where a site-root path resolves against github.com and
  // 404s — so absolute links are the CORRECT form there, not a violation.
  const astroConfigPath = path.join(REPO_ROOT, "website", "astro.config.mjs");
  const siteConfig = fs.existsSync(astroConfigPath) ? parseSiteConfig(read(astroConfigPath)) : null;
  const docMarkdown: ScanInput[] = walk(path.join(REPO_ROOT, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => ({ file: rel(f), text: read(f) }));

  const violations: Violation[] = [
    ...checkMapConsistency(model),
    ...checkVerbToPage(model, actualPages),
    ...checkPageToVerb(model, actualPages),
    ...checkVerbInReadme(model, readme),
    ...checkVerbInOverview(model, overview),
    ...scanVerbLast(scanInputs(), model),
    ...scanDocLinks(docMarkdown, siteConfig),
  ];

  if (violations.length === 0) {
    console.log(
      `check:docs — clean (${model.userVerbs.length} verbs; structural surface parity + verb-first grammar + host-agnostic doc links OK).`,
    );
    return 0;
  }

  const byCheck = new Map<string, Violation[]>();
  for (const v of violations) (byCheck.get(v.check) ?? byCheck.set(v.check, []).get(v.check)!).push(v);
  console.error(`check:docs — ${violations.length} violation(s):\n`);
  for (const [check, vs] of byCheck) {
    console.error(`  [${check}]`);
    for (const v of vs) console.error(`    - ${v.message}`);
    console.error("");
  }
  console.error(
    "This is a STRUCTURAL check (verb surface + grammar); a clean run does not\n" +
      "mean the docs' prose is current. Fix the above, or update the maintained\n" +
      "map in scripts/check-docs-surface.mts if a verb was renamed/retired.",
  );
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main());
}
