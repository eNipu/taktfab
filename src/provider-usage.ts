import { sh } from "./proc";

export interface ProviderWindow {
  pool: string;
  window: string;
  remaining?: number;
  resetsAt?: string;
}

function resetDate(value: string | number | undefined): string | undefined {
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value ?? "");
  return ms > 0 ? new Date(ms).toISOString() : undefined;
}

async function antigravityUsage(): Promise<ProviderWindow[]> {
  const run = await sh(["agy", "usage", "--json"], { timeoutMs: 8_000 });
  if (run.code !== 0) return [];
  const data = JSON.parse(run.stdout);
  if (data.status !== "SUCCESS" || typeof data.response !== "string") return [];
  const rows: ProviderWindow[] = [];
  for (const line of data.response.split("\n")) {
    const [group, window, percent, reset] = line.split("\t");
    const pool = group === "Gemini Models" ? "antigravity"
      : group === "Claude and GPT models" ? "antigravity-claude-gpt" : undefined;
    if (!pool || !window || !/^\d+(?:\.\d+)?%$/.test(percent ?? "")) continue;
    rows.push({ pool, window: window.replace(/ Limit Remaining$/, ""), remaining: parseFloat(percent) / 100, resetsAt: resetDate(reset) });
  }
  return rows;
}

async function codexUsage(): Promise<ProviderWindow[]> {
  const child = Bun.spawn(["codex", "app-server"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const timer = setTimeout(() => child.kill(), 8_000);
  try {
    const messages = [
      { id: 0, method: "initialize", params: { clientInfo: { name: "tfab", version: "0.1.0" } } },
      { method: "initialized" },
      { id: 1, method: "account/rateLimits/read" },
    ];
    await child.stdin.write(messages.map((message) => JSON.stringify(message) + "\n").join(""));
    await child.stdin.flush();
    let pending = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return [];
      const lines = (pending + chunk.value).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        let response;
        try { response = JSON.parse(line); } catch { continue; }
        if (response?.id !== 1) continue;
        const limits = response.result?.rateLimits;
        return [limits?.primary, limits?.secondary].flatMap((window) =>
          typeof window?.usedPercent === "number" ? [{
            pool: "chatgpt",
            window: window.windowDurationMins ? `${window.windowDurationMins / 60}h` : "Account",
            remaining: 1 - window.usedPercent / 100,
            resetsAt: resetDate(window.resetsAt),
          }] : [],
        );
      }
    }
  } finally {
    clearTimeout(timer);
    child.kill();
    await reader.cancel();
  }
}

export async function readProviderUsage() {
  const results = await Promise.allSettled([codexUsage(), antigravityUsage()]);
  return {
    checkedAt: new Date().toISOString(),
    windows: results.flatMap((result) => result.status === "fulfilled" ? result.value : []),
  };
}

let cached: { expires: number; read: ReturnType<typeof readProviderUsage> } | undefined;

export function dashboardProviderUsage() {
  if (!cached || cached.expires <= Date.now()) {
    cached = { expires: Date.now() + 60_000, read: readProviderUsage() };
  }
  return cached.read;
}
