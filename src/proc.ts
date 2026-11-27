import { resolve } from "node:path";
// Process helpers. Everything that touches the outside world goes through here.

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

export interface ExecOpts {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export async function sh(cmd: string[], opts: ExecOpts = {}): Promise<ExecResult> {
  const t0 = performance.now();
  let p: ReturnType<typeof Bun.spawn>;
  try {
    p = Bun.spawn(cmd, {
      cwd: opts.cwd,
      stdout: "pipe",
      stderr: "pipe",
      // Set PWD too: Bun.spawn changes the directory but passes the parent's PWD
      // through, and some CLIs (OpenCode) take their project directory from it.
      env: { ...process.env, ...(opts.cwd ? { PWD: resolve(opts.cwd) } : {}), ...opts.env },
    });
  } catch (e) {
    return { code: 127, stdout: "", stderr: String(e), ms: 0 };
  }
  let timedOut = false;
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        p.kill();
      }, opts.timeoutMs)
    : undefined;
  const [stdout, stderr] = await Promise.all([
    new Response(p.stdout as ReadableStream).text(),
    new Response(p.stderr as ReadableStream).text(),
  ]);
  const code = await p.exited;
  if (timer) clearTimeout(timer);
  return {
    code: timedOut ? 124 : code,
    stdout,
    stderr: timedOut ? `${stderr}\n[taktfab] timed out after ${opts.timeoutMs} ms` : stderr,
    ms: Math.round(performance.now() - t0),
  };
}

const GIT_ID = ["-c", "user.name=Taktfab", "-c", "user.email=taktfab@localhost", "-c", "commit.gpgsign=false"];

export function git(args: string[], cwd: string): Promise<ExecResult> {
  return sh(["git", ...GIT_ID, ...args], { cwd });
}

export async function gitOk(args: string[], cwd: string): Promise<string> {
  const r = await git(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}

export function tail(s: string, n = 2000): string {
  return s.length > n ? "…" + s.slice(-n) : s;
}

export function sha256(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export function shortId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${crypto.randomUUID().slice(0, 4)}`;
}
