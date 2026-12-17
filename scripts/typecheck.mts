#!/usr/bin/env node
// Typecheck wrapper around tsc: n8n Code node source is a *function body*
// (top-level `return` / `await`), which plain `tsc` rejects in .ts files
// (TS1108). This script wraps node files in `async function () { ... }`
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { scanNodeImports } from "../lib/compile.mts";
import { nodeFileContextDir } from "../lib/state.mts";
import { NO_TYPESCRIPT } from "../lib/validate.mts";

function resolveTypescript(): typeof import("typescript") {
  try {
    return createRequire(path.join(process.cwd(), "package.json"))("typescript");
  } catch {
    try {
      return createRequire(import.meta.url)("typescript");
    } catch {
      console.error(`${NO_TYPESCRIPT} in ${process.cwd()} — node-file typechecking needs it: npm i -D typescript`);
      process.exit(3);
    }
  }
}
const ts = resolveTypescript();

const PREFIX = "async function __n8nNode() {\n";
const SUFFIX = "\n}\nvoid __n8nNode;\n";

// Scope matching compares BOTH spellings of both sides. Symlinks split the
// path space in two directions at once: a symlinked sync-dir prefix (macOS
// /tmp -> /private/tmp) leaves the compiler's file names REALPATHED (the OS
// resolves process.cwd()) while the scope dirs arrive spelled — and a
// symlinked dir INSIDE the project (workflows/ -> elsewhere) leaves the file
// names SPELLED (tsc's include glob reports the traversal spelling) while a
// realpathed scope dir no longer matches. Either mismatch silently drops
// every node diagnostic from a scoped run (Plan 79 task 4).
function realDirOf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
const scopeDirs = process.argv.slice(2).flatMap((d) => {
  const resolved = path.resolve(d);
  const real = realDirOf(resolved);
  return real === resolved ? [resolved] : [resolved, real];
});
function under(file: string, dir: string): boolean {
  return file === dir || file.startsWith(dir + path.sep);
}
function inScope(fileName: string): boolean {
  if (scopeDirs.length === 0) return true;
  const spelled = path.resolve(fileName);
  const real = realDirOf(spelled);
  if (scopeDirs.some((dir) => under(spelled, dir) || under(real, dir))) return true;
  if (spelled.includes(`${path.sep}node_modules${path.sep}`) || isNodeFile(spelled)) return false;
  return under(spelled, projectDir) || under(real, projectDir);
}

const configPath = ts.findConfigFile(process.cwd(), ts.sys.fileExists, "tsconfig.json");
if (!configPath) {
  console.error("tsconfig.json not found");
  process.exit(2);
}
const projectDir = path.dirname(path.resolve(configPath));
const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    console.error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    process.exit(2);
  },
});
if (!parsed) process.exit(2);

function isNodeFile(fileName: string): boolean {
  if (fileName.endsWith(".d.ts") || fileName.endsWith(".remote.js")) return false;
  if (!/\.(ts|js)$/.test(fileName)) return false;
  return nodeFileContextDir(fileName) !== null;
}

const wrapped = new Map<string, number>();
const host = ts.createCompilerHost(parsed.options);
const originalReadFile = host.readFile.bind(host);
host.readFile = (fileName) => {
  const text = originalReadFile(fileName);
  if (text === undefined || !isNodeFile(fileName)) return text;
  const { importBlock, body, importLines } = scanNodeImports(text);
  wrapped.set(path.resolve(fileName), importLines);
  return importBlock + PREFIX + body + SUFFIX;
};

const program = ts.createProgram(parsed.fileNames, parsed.options, host);
let problems = 0;
for (const d of ts.getPreEmitDiagnostics(program)) {
  const message = ts.flattenDiagnosticMessageText(d.messageText, "\n");
  if (!d.file) {
    console.error(`error TS${d.code}: ${message}`);
    problems++;
    continue;
  }
  if (!inScope(d.file.fileName)) continue;
  const { line, character } = d.file.getLineAndCharacterOfPosition(d.start!);
  const importLines = wrapped.get(path.resolve(d.file.fileName));
  let displayLine = line + 1;
  if (importLines !== undefined && displayLine > importLines) displayLine -= 1;
  if (importLines !== undefined && displayLine < 1) continue;
  const rel = path.relative(process.cwd(), d.file.fileName);
  const category = ts.DiagnosticCategory[d.category].toLowerCase();
  console.error(`${rel}(${displayLine},${character + 1}): ${category} TS${d.code}: ${message}`);
  if (d.category === ts.DiagnosticCategory.Error) problems++;
}

if (problems > 0) {
  console.error(`\n${problems} error(s)`);
  process.exit(1);
}
console.log("typecheck OK");
