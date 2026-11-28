import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { normalize } from "../src/config";
import { gitOk } from "../src/proc";

export function tmp(prefix = "tf-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function write(root: string, files: Record<string, string>) {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
}

/** A tiny git repo with a buggy add() and nested AGENTS.md files. */
export async function demoRepo(): Promise<string> {
  const repo = tmp("tf-repo-");
  write(repo, {
    "package.json": JSON.stringify({ name: "demo", type: "module" }, null, 2),
    "AGENTS.md": "Root rules: plain JavaScript, ES modules, no dependencies.",
    "src/AGENTS.md": "src rules: pure functions only.",
    "src/math.js": "export const add = (a, b) => 0;\n",
    "src/auth/login.js": "export const login = () => false;\n",
    "docs/README.md": "docs\n",
  });
  await gitOk(["init", "-q", "-b", "main"], repo);
  await gitOk(["add", "-A"], repo);
  await gitOk(["commit", "-q", "-m", "init"], repo);
  return repo;
}

export function testConfig(overrides: any = {}) {
  const state = tmp("tf-state-");
  return normalize({
    factory: { name: "test" },
    state: { store: `sqlite://${join(state, "ledger.db")}` },
    runtime: { driver: "local" },
    budgets: { per_run_usd: 3, per_day_usd: 25 },
    gates: { G2_merge: { when: "risk < 30" } },
    verify: { retries: 2 },
    security: { scanners: [] },
    memory: { enabled: false },
    ...overrides,
  }, state);
}

export const ADD_TEST = `import { expect, test } from "bun:test";
import { add } from "../src/math.js";
test("adds two numbers", () => expect(add(2, 3)).toBe(5));
test("handles negatives", () => expect(add(-2, 1)).toBe(-1));
`;
