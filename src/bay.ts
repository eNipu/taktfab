// Bays: one throwaway workspace per run. Every bay is a self-contained local
// clone (objects hard-linked, no remote, no pointer back to your checkout).
// A git worktree is not enough: its .git file points at the main repository,
// and harnesses such as OpenCode follow it and edit your real checkout. It
// would also break git inside a container that mounts only the bay.
// M0 drivers:
//   local            clone on this machine, no isolation (development and tests only)
//   docker           clone mounted into a container with --network none
//   apple-container  clone mounted into an Apple `container` VM
//   smolvm           clone mounted into a smolvm microVM (libkrun: Hypervisor.framework
//                    on macOS, KVM on Linux), its own kernel, network off
//   kata             clone bind-mounted into a Kata Containers / Firecracker microVM
//                    (kata-runtime, OCI bundle per bay), its own kernel; no CNI, so
//                    network is fail-closed "none" (M3 "Scales": runs on k8s nodes)
// Verification commands run inside the bay. M0 limitation: agent CLIs run on
// the host inside the bay clone and rely on their own sandbox modes; M1 moves
// harnesses into the bay image.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Driver } from "./config";
import { type ExecResult, git, gitOk, sh, shortId } from "./proc";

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
  /** Hostnames a bay on network "egress-allowlist" may reach (smolvm enforces it). */
  egressAllow?: string[];
}

export async function driverAvailable(driver: Driver): Promise<{ ok: boolean; detail: string }> {
  if (driver === "local") return { ok: true, detail: "local clone, no isolation" };
  if (driver === "smolvm") {
    const r = await sh(["smolvm", "--version"], { timeoutMs: 8000 });
    if (r.code !== 0) return { ok: false, detail: "smolvm is not installed (brew install smol-machines/tap/smolvm)" };
    if (process.platform === "linux" && !existsSync("/dev/kvm")) return { ok: false, detail: "smolvm needs /dev/kvm on Linux" };
    return { ok: true, detail: r.stdout.trim() };
  }
  if (driver === "kata") {
    const r = await sh(["kata-runtime", "--version"], { timeoutMs: 8000 });
    if (r.code !== 0) return { ok: false, detail: "kata-runtime is not installed (kata-containers + firecracker)" };
    if (process.platform === "linux" && !existsSync("/dev/kvm")) return { ok: false, detail: "kata (Firecracker) needs /dev/kvm on Linux" };
    return { ok: true, detail: r.stdout.trim() || "kata-runtime" };
  }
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
  cli: "docker" | "container" | "smolvm" | "kata";
  image: string;
  /** Agents must reach their vendor: "bridge" by default. The test container stays on --network none.
   *  kata ignores this: its microVMs get a network namespace but no interfaces (fail-closed, no CNI). */
  network: string;
  /** host:container[:ro] mounts, such as a credentials folder you signed in to. */
  mounts: string[];
  /** Environment variables passed through by name. */
  env: string[];
  /** smolvm only: the hosts the agent may reach. Empty means open egress (on network "bridge"). */
  allowHosts?: string[];
}

/**
 * Run an agent CLI in its own container: the bay mounted at the same path as on the
 * host, so prompts, ACP file paths and the MCP gateway's arguments all stay valid.
 */
export function agentWrap(c: AgentContainer, workdir: string, extraMounts: string[] = []): (cmd: string[]) => string[] {
  const home = process.env.HOME ?? "";
  const expand = (m: string) => (m.startsWith("~/") ? home + m.slice(1) : m);
  if (c.cli === "kata") {
    // One throwaway Firecracker microVM per agent call: a fresh OCI bundle whose
    // process is the agent command itself. `kata-runtime run` blocks until it
    // exits, then the VM and bundle are deleted. No CNI → no network at all.
    return (cmd) => {
      const id = `tf-a-${shortId("").replace(/[^a-z0-9]/g, "").slice(0, 12)}`;
      const bundle = `${workdir}.kata-${id}`;
      // Note: env vars are NOT passed to kata one-shots (they would land in the
      // bundle's config.json on disk); credentials go in via read-only mounts.
      writeKataBundle(bundle, kataConfig(c.image, workdir, ["/bin/sh", "-c", cmd.join(" ")],
        [...c.mounts, ...extraMounts].map((m) => kataMount(expand(m)))));
      const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
      return ["sh", "-c", `kata-runtime run --bundle ${q(bundle)} ${q(id)}; rc=$?; kata-runtime delete --force ${q(id)} >/dev/null 2>&1; rm -rf ${q(bundle)}; exit $rc`];
    };
  }
  if (c.cli === "smolvm") {
    // One throwaway microVM per agent call (`machine run` removes it on exit).
    // Secrets go in by name (--secret-env), never on the command line.
    const net = c.network === "none" ? [] : c.allowHosts?.length ? c.allowHosts.flatMap((h) => ["--allow-host", h]) : ["--net"];
    return (cmd) => [
      "smolvm", "machine", "run", "-i", ...net, "--image", c.image,
      "-v", `${workdir}:${workdir}`, "-w", workdir,
      ...[...c.mounts, ...extraMounts].flatMap((m) => ["-v", expand(m)]),
      ...c.env.flatMap((e) => ["--secret-env", `${e}=${e}`]),
      "--", ...cmd,
    ];
  }
  // --init: the agent is not PID 1, which ignores SIGTERM. Without it a timed-out
  // agent's container keeps running, and so does the `run` client Taktfab waits on.
  return (cmd) => [
    c.cli, "run", "--rm", "-i", "--init", "--network", c.network,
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

/**
 * Reopen a bay another run created: a fork (`tfab fork`) continues in the same
 * workspace, with the same machine or container, when the original bay is still
 * on disk. `bayRun` is the run that created it; its machine is named after it.
 */
export function reopenBay(runId: string, bayRun: string, done: { path: string; branch: string; driver: Driver }): Bay {
  const name = `tf-${bayRun}`.toLowerCase();
  if (done.driver === "local") {
    return {
      id: runId, driver: "local", isolated: false, workdir: done.path, branch: done.branch,
      exec: (command, timeoutMs) => sh(["sh", "-c", command], { cwd: done.path, timeoutMs }),
      destroy: async () => removeBay(done.path),
    };
  }
  if (done.driver === "smolvm") {
    return {
      id: runId, driver: "smolvm", isolated: true, workdir: done.path, branch: done.branch,
      exec: (command, timeoutMs) => sh(["smolvm", "machine", "exec", "--name", name, "-w", "/work", "--", "sh", "-lc", SMOLVM_FRESH + command], { timeoutMs }),
      destroy: async () => {
        await sh(["smolvm", "machine", "delete", "--name", name, "--force"], { timeoutMs: 60_000 });
        removeBay(done.path);
      },
    };
  }
  if (done.driver === "kata") {
    return {
      id: runId, driver: "kata", isolated: true, workdir: done.path, branch: done.branch,
      exec: (command, timeoutMs) => sh(["kata-runtime", "exec", name, "sh", "-lc", `cd /work && ${command}`], { timeoutMs }),
      destroy: async () => {
        await sh(["kata-runtime", "delete", "--force", name], { timeoutMs: 60_000 });
        rmSync(kataBundleFor(done.path, bayRun), { recursive: true, force: true });
        removeBay(done.path);
      },
    };
  }
  const cli = done.driver === "docker" ? "docker" : "container";
  return {
    id: runId, driver: done.driver, isolated: true, workdir: done.path, branch: done.branch,
    exec: (command, timeoutMs) => sh([cli, "exec", name, "sh", "-lc", `cd /work && ${command}`], { timeoutMs }),
    destroy: async () => {
      if (cli === "docker") await sh(["docker", "rm", "-f", name]);
      else { await sh(["container", "stop", name]); await sh(["container", "delete", name]); }
      removeBay(done.path);
    },
  };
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
  const name = `tf-${o.runId}`.toLowerCase();
  if (o.driver === "smolvm") return smolvmBay(o, name, path, branch);
  if (o.driver === "kata") return kataBay(o, name, path, branch);
  const cli = o.driver === "docker" ? "docker" : "container";
  const running = (await sh([cli, "inspect", name], { timeoutMs: 8000 })).code === 0;
  if (!running) {
    const args = [cli, "run", "-d", "--name", name];
    if (cli === "docker") args.push(...dockerNetArgs(o.network));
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

/** Docker network flags: "open" uses default networking; anything else (including egress-allowlist) fails closed to --network none. */
export function dockerNetArgs(network?: string): string[] {
  return network === "open" ? [] : ["--network", "none"];
}

/** smolvm network flags: "open" is any host, "egress-allowlist" only the hostnames given, anything else none. */
export function smolvmNet(network: string, allow: string[]): string[] {
  if (network === "open") return ["--net"];
  if (network !== "egress-allowlist") return [];
  return allow.filter((h) => /^[a-z0-9*][a-z0-9.*-]*\.[a-z]{2,}$/i.test(h)) // real hostnames, not names like "router"
    .flatMap((h) => (h.includes("*") ? ["--allow-host-pattern", h] : ["--allow-host", h]));
}

// virtiofs can serve a just-written host file from the guest's page cache (a cached
// read keeps the old bytes for a moment), so every exec drops the guest's caches
// first: verification runs right after an agent wrote on the host and must see it.
// Best-effort: an image whose user is not root simply skips the drop.
const SMOLVM_FRESH = "echo 3 > /proc/sys/vm/drop_caches 2>/dev/null; ";

// ---------- Kata / Firecracker ----------

/** The OCI bundle dir for a bay: stateDir/bays/tf-<run>.bundle (next to the clone). */
function kataBundleFor(bayPath: string, bayRun: string): string {
  return join(dirname(bayPath), `tf-${bayRun.toLowerCase()}.bundle`);
}

/** One "host:guest[:ro]" mount spec as an OCI mount entry. */
function kataMount(m: string) {
  const [source, destination, ...rest] = m.split(":");
  return { destination: destination ?? source, type: "bind", source, options: ["rw", "bind", ...(rest.includes("ro") ? ["ro"] : [])] };
}

/**
 * A minimal OCI runtime spec for kata-runtime: the clone bind-mounted at /work
 * (same path as on the host, so prompts and ACP file paths stay valid), a
 * network namespace with no interfaces — egress is fail-closed "none" because
 * we run no CNI. `rootfs` is a directory (extract an image once: docker export).
 */
export function kataConfig(rootfs: string, workdir: string, args: string[], extraMounts: any[] = []): any {
  return {
    ociVersion: "1.0.2",
    process: {
      terminal: false,
      user: { uid: 0, gid: 0 },
      args,
      env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root", "TERM=xterm"],
      cwd: "/work",
    },
    root: { path: rootfs, readonly: false },
    mounts: [
      { destination: "/proc", type: "proc", source: "proc" },
      { destination: "/dev", type: "tmpfs", source: "tmpfs", options: ["nosuid", "strictatime", "mode=755", "size=65536k"] },
      { destination: "/sys", type: "sysfs", source: "sysfs", options: ["nosuid", "noexec", "nodev", "ro"] },
      ...extraMounts,
      { destination: "/work", type: "bind", source: workdir, options: ["rw", "bind"] },
    ],
    linux: { namespaces: [{ type: "pid" }, { type: "network" }, { type: "ipc" }, { type: "uts" }, { type: "mount" }] },
  };
}

export function writeKataBundle(bundle: string, spec: any): void {
  if (!existsSync(spec.root.path)) throw new Error(`kata: runtime.image must be a rootfs directory, got "${spec.root.path}" (docker export <img> | tar -x -C <dir>)`);
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(bundle, "config.json"), JSON.stringify(spec, null, 2));
}

/** A Kata/Firecracker microVM per bay: an OCI bundle with the clone at /work, driven by kata-runtime. */
async function kataBay(o: BayOpts, name: string, path: string, branch: string): Promise<Bay> {
  const rt = (...args: string[]) => ["kata-runtime", ...args];
  const bundle = kataBundleFor(path, o.runId);
  if (!existsSync(join(bundle, "config.json"))) {
    writeKataBundle(bundle, kataConfig(o.image ?? "", path, ["/bin/sh", "-c", "sleep infinity"]));
  }
  const st = await sh(rt("state", name), { timeoutMs: 15_000 });
  if (st.code !== 0) { // not created yet
    const c = await sh(rt("create", "--bundle", bundle, name), { timeoutMs: 60_000 });
    if (c.code !== 0) throw new Error(`could not create kata bay: ${(c.stderr || c.stdout).trim()}`);
  }
  if (st.code !== 0 || !/:\s*"running"/.test(st.stdout)) { // created or stopped: boot it
    const r = await sh(rt("start", name), { timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`could not start kata bay: ${(r.stderr || r.stdout).trim()}`);
  }
  return {
    id: o.runId, driver: "kata", isolated: true, workdir: path, branch,
    exec: (command, timeoutMs) => sh(rt("exec", name, "sh", "-lc", `cd /work && ${command}`), { timeoutMs }),
    destroy: async () => {
      await sh(rt("delete", "--force", name), { timeoutMs: 60_000 });
      rmSync(bundle, { recursive: true, force: true });
      removeBay(path);
    },
  };
}

/** A smolvm microVM with the clone at /work. Network is off unless runtime.defaults.network says otherwise. */
async function smolvmBay(o: BayOpts, name: string, path: string, branch: string): Promise<Bay> {
  const vm = (sub: string, ...args: string[]) => ["smolvm", "machine", sub, "--name", name, ...args];
  const status = await sh(vm("status"), { timeoutMs: 15_000 });
  if (status.code !== 0) { // not there yet
    const net = smolvmNet(o.network ?? "none", o.egressAllow ?? []);
    const c = await sh([...vm("create"), "--image", o.image ?? "oven/bun:1", "-v", `${path}:/work`, "-w", "/work", ...net], { timeoutMs: 60_000 });
    if (c.code !== 0) throw new Error(`could not create smolvm bay: ${(c.stderr || c.stdout).trim()}`);
  }
  if (!/: running/.test(status.stdout)) { // created or stopped: boot it (pulls the image the first time)
    const r = await sh(vm("start"), { timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`could not start smolvm bay: ${(r.stderr || r.stdout).trim()}`);
  }
  return {
    id: o.runId, driver: "smolvm", isolated: true, workdir: path, branch,
    exec: (command, timeoutMs) => sh([...vm("exec"), "-w", "/work", "--", "sh", "-lc", SMOLVM_FRESH + command], { timeoutMs }),
    destroy: async () => {
      await sh([...vm("delete"), "--force"], { timeoutMs: 60_000 });
      removeBay(path);
    },
  };
}
