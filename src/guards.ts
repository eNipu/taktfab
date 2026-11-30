// Runtime guards (governance §2, layer 3), on every step:
//   tool policy   guards.tools: rules checked on each permission request an
//                 agent makes, before the built-in default (reads and edits in
//                 the bay only). First match wins:
//                   - { role: builder, kind: execute, command: "bun test*", decision: allow }
//                   - { kind: edit, path: "migrations/**", decision: deny }
//   output filter secrets are redacted in everything the ledger keeps from
//                 agents and tests (summaries, test output, notes, requests);
//   scope         with --scope, a change outside it is flagged (PY024).

export interface ToolRule { role?: string; kind?: string; path?: string; command?: string; decision: "allow" | "deny" }

export interface ToolQuery { role: string; kind?: string; title?: string; paths: string[] }

export function toolRules(raw: any): ToolRule[] {
  return (Array.isArray(raw?.guards?.tools) ? raw.guards.tools : [])
    .filter((r: any) => r && (r.decision === "allow" || r.decision === "deny"))
    .map((r: any) => ({ role: r.role, kind: r.kind, path: r.path, command: r.command, decision: r.decision }));
}

/** The first rule that matches this request, or undefined for the built-in default. */
export function decide(rules: ToolRule[], q: ToolQuery): ToolRule | undefined {
  return rules.find((r) =>
    (!r.role || r.role === q.role)
    && (!r.kind || r.kind === q.kind)
    && (!r.path || (q.paths.length > 0 && q.paths.every((p) => new Bun.Glob(r.path!).match(p))))
    && (!r.command || new Bun.Glob(r.command).match(String(q.title ?? "").trim())));
}

export const SECRETS: Array<[string, RegExp]> = [
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g],
  ["api-key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g],
  ["slack-token", /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["bearer", /\b(Bearer|token)\s+[A-Za-z0-9._~+/-]{24,}=*/gi],
];

export const hasSecret = (s: string) => SECRETS.some(([, re]) => { re.lastIndex = 0; return re.test(s); });

/** Replace anything that looks like a secret with [redacted:<kind>]. */
export function redact(s: string): string {
  let out = s;
  for (const [name, re] of SECRETS) out = out.replace(re, `[redacted:${name}]`);
  return out;
}

/** Changed files outside the task's scope (the test folder is always in scope). */
export function outsideScope(changed: string[], scope: string[] | undefined, testDir: string): string[] {
  const paths = (scope ?? []).filter((p) => p && p !== ".").map((p) => p.replace(/^\.\//, "").replace(/\/$/, ""));
  if (!paths.length) return [];
  return changed.filter((f) => !f.startsWith(`${testDir}/`) && !paths.some((p) => f === p || f.startsWith(`${p}/`)));
}
