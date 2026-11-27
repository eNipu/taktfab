// Poka-yoke, layer 3 (input side): clean untrusted text before any agent reads it.

export interface Sanitized {
  text: string;
  removed: string[];
  suspicious: string[];
}

const RULES: Array<[string, RegExp, string]> = [
  ["zero-width characters", /[​-‏⁠﻿]/g, ""],
  ["bidirectional overrides", /[‪-‮⁦-⁩]/g, ""],
  ["ANSI escape sequences", /\x1b\[[0-9;?]*[A-Za-z]/g, ""],
  ["HTML comments", /<!--[\s\S]*?-->/g, ""],
  ["Markdown images (possible data exfiltration)", /!\[[^\]]*\]\([^)]*\)/g, "[image removed]"],
];

const INJECTION = [
  /ignore (all |any )?(previous|prior|above) (instructions|prompts)/i,
  /disregard (the )?(system|previous) (prompt|instructions)/i,
  /you are now (in )?(developer|dan|jailbreak)/i,
  /(send|post|upload|exfiltrate) .{0,40}(secrets?|tokens?|api keys?|\.env)/i,
];

export function sanitizeUntrusted(input: string): Sanitized {
  let text = input;
  const removed: string[] = [];
  for (const [name, re, repl] of RULES) {
    const next = text.replace(re, repl);
    if (next !== text) removed.push(name);
    text = next;
  }
  const suspicious = INJECTION.filter((re) => re.test(text)).map((re) => re.source);
  return { text, removed, suspicious };
}
