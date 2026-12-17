import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const MANIFEST_FILE = ".decanter-template.json";

export interface TemplateManifest {
  version: string;
  files: Record<string, string>;
}

export function readManifest(dir: string): TemplateManifest {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, MANIFEST_FILE), "utf8")) as Partial<TemplateManifest>;
    const files = raw.files && typeof raw.files === "object" ? raw.files : {};
    return { version: typeof raw.version === "string" ? raw.version : "0.0.0", files };
  } catch {
    return { version: "0.0.0", files: {} };
  }
}

export function writeManifest(dir: string, manifest: TemplateManifest): void {
  const files = Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify({ version: manifest.version, files }, null, 2) + "\n");
}

export function hasManifest(dir: string): boolean {
  return existsSync(path.join(dir, MANIFEST_FILE));
}

export type TemplateOutcome =
  | "added"
  | "uptodate"
  | "update"
  | "converged"
  | "drift-modified"
  | "drift-conflict"
  | "adopt";

export function classifyTemplateFile(input: {
  exists: boolean;
  targetHash?: string;
  templateHash: string;
  manifestHash?: string;
}): TemplateOutcome {
  const { exists, targetHash, templateHash, manifestHash } = input;
  if (!exists) return "added";
  if (manifestHash === undefined) return targetHash === templateHash ? "uptodate" : "adopt";
  const pristine = targetHash === manifestHash;
  if (templateHash === manifestHash) return pristine ? "uptodate" : "drift-modified";
  if (pristine) return "update";
  if (targetHash === templateHash) return "converged";
  return "drift-conflict";
}
