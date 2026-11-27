// Sealed contracts: the tester's acceptance tests are hashed before the build.
// Any change, deletion or rename of a sealed file fails the run.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { sha256 } from "./proc";

export type SealManifest = Record<string, string>;

export function listFiles(root: string, dir: string): string[] {
  const abs = join(root, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  const walk = (p: string) => {
    for (const name of readdirSync(p)) {
      if (name === "node_modules" || name === ".git") continue;
      const full = join(p, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full));
    }
  };
  walk(abs);
  return out.sort();
}

export function sealFiles(root: string, files: string[]): SealManifest {
  const m: SealManifest = {};
  for (const f of files) m[f] = sha256(readFileSync(join(root, f)));
  return m;
}

export function sealHash(m: SealManifest): string {
  return sha256(JSON.stringify(Object.entries(m).sort()));
}

/** Returns the sealed files that were changed or deleted. Empty = seal intact. */
export function checkSeal(root: string, m: SealManifest): string[] {
  const broken: string[] = [];
  for (const [f, h] of Object.entries(m)) {
    const p = join(root, f);
    if (!existsSync(p) || sha256(readFileSync(p)) !== h) broken.push(f);
  }
  return broken;
}
