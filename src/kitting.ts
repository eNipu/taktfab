// Kitting, M0: the instruction spine for a monorepo. For each path the task
// touches, collect AGENTS.md from the repo root down to that path (never
// siblings), compile them into one file, and compute the sparse-checkout set.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

export interface Kit {
  spine: string[];
  compiled: string;
  sparse: string[];
  tokens: number;
}

const INSTRUCTION_FILES = ["AGENTS.md"];

export function compileSpine(repo: string, scope: string[] = ["."]): Kit {
  const spine: string[] = [];
  const sparse = new Set<string>();
  for (const raw of scope.length ? scope : ["."]) {
    const rel = normalize(raw).replace(/^\.\/?/, "").replace(/\/$/, "");
    const abs = join(repo, rel);
    const isDir = rel === "" || (existsSync(abs) && statSync(abs).isDirectory());
    const dir = isDir ? rel : dirname(rel) === "." ? "" : dirname(rel);
    if (dir) sparse.add(dir);
    const parts = dir ? dir.split("/") : [];
    for (let i = 0; i <= parts.length; i++) {
      const level = parts.slice(0, i).join("/");
      for (const f of INSTRUCTION_FILES) {
        const p = level ? `${level}/${f}` : f;
        if (existsSync(join(repo, p)) && !spine.includes(p)) spine.push(p);
      }
    }
  }
  spine.sort((a, b) => a.split("/").length - b.split("/").length);
  const compiled = spine.length
    ? [
        "# Compiled instructions (root → leaf; later sections override earlier ones)",
        ...spine.map((p) => `\n<!-- from: ${p} -->\n${readFileSync(join(repo, p), "utf8").trim()}`),
      ].join("\n")
    : "";
  return { spine, compiled, sparse: [...sparse].sort(), tokens: Math.ceil(compiled.length / 4) };
}
