// Bays: one throwaway workspace per run. Every bay is a self-contained local
// clone (objects hard-linked, no remote, no pointer back to your checkout).
// A git worktree is not enough: its .git file points at the main repository,
// and harnesses such as OpenCode follow it and edit your real checkout. It
// would also break git inside a container that mounts only the bay.
// M0 drivers:
//   local            clone on this machine, no isolation (development and tests only)
//   docker           clone mounted into a container with --network none
//   apple-container  clone mounted into an Apple `container` VM
// Verification commands run inside the bay. M0 limitation: agent CLIs run on
// the host inside the bay clone and rely on their own sandbox modes; M1 moves
// harnesses into the bay image.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Driver } from "./config";
import { type ExecResult, git, gitOk, sh } from "./proc";

export interface Bay {
  id: string;
  driver: Driver;
  isolated: boolean;
  workdir: string;
  branch: string;
  exec(command: string, timeoutMs?: number): Promise<ExecResult>;
  destroy(): Promise<void>;
}

export interface BayOpts {
  driver: Driver;
  repo: string;
  stateDir: string;
  runId: string;
  base: string;
  sparse?: string[];
  image?: string;
  network?: string;
}

export async function driverAvailable(driver: Driver): Promise<{ ok: boolean; detail: string }> {
  if (driver === "local") return { ok: true, detail: "local clone, no isolation" };
  if (driver === "docker") {
    const r = await sh(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 8000 });
    return r.code === 0 && r.stdout.trim() ? { ok: true, detail: `docker ${r.stdout.trim()}` } : { ok: false, detail: "Docker daemon is not running (start Docker Desktop or OrbStack)" };
  }
  const r = await sh(["container", "system", "status"], { timeoutMs: 8000 });
  const down = r.code !== 0 || /not running|not registered/i.test(r.stdout + r.stderr);
  return down ? { ok: false, detail: "Apple container system is not running (run: container system start)" } : { ok: true, detail: "Apple container" };
}

async function prepareClone(o: BayOpts): Promise<{ path: string; branch: string }> {
  const path = join(o.stateDir, "bays", o.runId);
  const branch = `taktfab/${o.runId}`;
  if (existsSync(join(path, ".git"))) return { path, branch }; // resume
  mkdirSync(join(o.stateDir, "bays"), { recursive: true });
  await gitOk(["clone", "--quiet", "--local", "--no-checkout", o.repo, path], o.stateDir);
  await gitOk(["update-ref", `refs/heads/${o.base}`, `refs/remotes/origin/${o.base}`], path);
  await gitOk(["remote", "remove", "origin"], path); // nothing in the bay leads back to your checkout
  const sparse = (o.sparse ?? []).filter((d) => d && d !== ".");
  if (sparse.length) await gitOk(["sparse-checkout", "set", "--cone", ...sparse], path);
  await gitOk(["checkout", "--quiet", "-b", branch, o.base], path);
  return { path, branch };
}

export interface AgentContainer {
  cli: "docker" | "container";
  image: string;
  /** Agents must reach their vendor: "bridge" by default. The test container stays on --network none. */
  network: string;
  /** host:container[:ro] mounts, such as a credentials folder you signed in to. */
  mounts: string[];
  /** Environment variables passed through by name. */
  env: string[];
}

/**
 * Run an agent CLI in its own container: the bay mounted at the same path as on the
 * host, so prompts, ACP file paths and the MCP gateway's arguments all stay valid.
 */
export function agentWrap(c: AgentContainer, workdir: string, extraMounts: string[] = []): (cmd: string[]) => string[] {
  const home = process.env.HOME ?? "";
  const expand = (m: string) => (m.startsWith("~/") ? home + m.slice(1) : m);
  return (cmd) => [
    c.cli, "run", "--rm", "-i", "--network", c.network,
    "-v", `${workdir}:${workdir}`, "-w", workdir,
    ...[...c.mounts, ...extraMounts].flatMap((m) => ["-v", expand(m)]),
    ...c.env.flatMap((e) => ["-e", e]),
    c.image, ...cmd,
  ];
}

/** Remove a bay's files. The run's branch lives on in the main repo once fetched. */
export function removeBay(path: string) {
  rmSync(path, { recursive: true, force: true });
}

export async function createBay(o: BayOpts): Promise<Bay> {
  const { path, branch } = await prepareClone(o);
  if (o.driver === "local") {
    return {
      id: o.runId, driver: "local", isolated: false, workdir: path, branch,
      exec: (command, timeoutMs) => sh(["sh", "-c", command], { cwd: path, timeoutMs }),
      destroy: async () => removeBay(path),
    };
  }
  const cli = o.driver === "docker" ? "docker" : "container";
  const name = `tf-${o.runId}`.toLowerCase();
  const running = (await sh([cli, "inspect", name], { timeoutMs: 8000 })).code === 0;
  if (!running) {
    const args = [cli, "run", "-d", "--name", name];
    if (cli === "docker" && (o.network ?? "none") === "none") args.push("--network", "none");
    args.push("-v", `${path}:/work`, o.image ?? "oven/bun:1", "sleep", "infinity");
    const r = await sh(args, { timeoutMs: 180_000 });
    if (r.code !== 0) throw new Error(`could not start ${o.driver} bay: ${r.stderr.trim()}`);
  }
  return {
    id: o.runId, driver: o.driver, isolated: true, workdir: path, branch,
    exec: (command, timeoutMs) => sh([cli, "exec", name, "sh", "-lc", `cd /work && ${command}`], { timeoutMs }),
    destroy: async () => {
      if (cli === "docker") await sh(["docker", "rm", "-f", name]);
      else { await sh(["container", "stop", name]); await sh(["container", "delete", name]); }
      removeBay(path);
    },
  };
}
