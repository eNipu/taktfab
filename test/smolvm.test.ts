import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ACP_AGENTS, AcpHarness } from "../src/acp";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { agentWrap, createBay, driverAvailable, smolvmNet } from "../src/bay";
import { normalize } from "../src/config";
import { git, sh } from "../src/proc";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

// The real tests need smolvm and oven/bun:1 already in its image cache (they never pull).
const IMAGE = "oven/bun:1";
const HAVE = (await driverAvailable("smolvm")).ok
  && (await sh(["smolvm", "machine", "run", "--image", IMAGE, "--", "true"], { timeoutMs: 60_000 })).code === 0;

describe("smolvm driver", () => {
  test("network: none by default, open, or only the real hostnames of an allow-list", () => {
    expect(smolvmNet("none", ["x.com"])).toEqual([]);
    expect(smolvmNet("open", [])).toEqual(["--net"]);
    expect(smolvmNet("egress-allowlist", ["router", "forge", "registry.npmjs.org", "*.githubusercontent.com"]))
      .toEqual(["--allow-host", "registry.npmjs.org", "--allow-host-pattern", "*.githubusercontent.com"]);
    expect(smolvmNet("egress-allowlist", ["router", "mirror"])).toEqual([]); // names, not hosts: no network at all
  });

  test("agent wrap: a throwaway microVM, same-path bay, egress to the allowed hosts, secrets by name", () => {
    process.env.HOME = process.env.HOME ?? "/home/x";
    const w = agentWrap({ cli: "smolvm", image: "img:1", network: "bridge", mounts: ["~/.claude:/root/.claude"], env: ["ANTHROPIC_API_KEY"], allowHosts: ["api.anthropic.com"] }, "/bays/r-1", ["/src:/src:ro"]);
    expect(w(["claude", "-p", "hi"])).toEqual(["smolvm", "machine", "run", "-i", "--allow-host", "api.anthropic.com", "--image", "img:1",
      "-v", "/bays/r-1:/bays/r-1", "-w", "/bays/r-1", "-v", `${process.env.HOME}/.claude:/root/.claude`, "-v", "/src:/src:ro",
      "--secret-env", "ANTHROPIC_API_KEY=ANTHROPIC_API_KEY", "--", "claude", "-p", "hi"]);
    expect(agentWrap({ cli: "smolvm", image: "i", network: "bridge", mounts: [], env: [] }, "/b")(["x"]).slice(0, 5)).toEqual(["smolvm", "machine", "run", "-i", "--net"]);
    expect(agentWrap({ cli: "smolvm", image: "i", network: "none", mounts: [], env: [] }, "/b")(["x"])).not.toContain("--net");
  });

  test("config: driver smolvm and runtime.defaults.egress_allow", () => {
    const c = normalize({ runtime: { driver: "smolvm", defaults: { network: "egress-allowlist", egress_allow: ["registry.npmjs.org"] } } }, tmp());
    expect([c.driver, c.network, c.egressAllow]).toEqual(["smolvm", "egress-allowlist", ["registry.npmjs.org"]]);
  });

  test.skipIf(!HAVE)("a real bay: the clone at /work, writes land on the host, no network, then it is gone", async () => {
    const repo = await demoRepo();
    const state = tmp("tf-smol-");
    const runId = `r-${Date.now().toString(36)}`;
    const bay = await createBay({ driver: "smolvm", repo, stateDir: state, runId, base: "main", image: IMAGE, network: "none" });
    try {
      expect(bay.isolated).toBe(true);
      const r = await bay.exec("ls src && echo 'export const sub = (a, b) => a - b;' > src/sub.js && test -d /run/smolvm && echo in-vm", 60_000);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("math.js");
      expect(r.stdout).toContain("in-vm");
      expect(readFileSync(join(bay.workdir, "src/sub.js"), "utf8")).toContain("a - b");
      expect((await git(["status", "--porcelain"], bay.workdir)).stdout).toContain("src/sub.js");
      const net = await bay.exec(`bun -e 'try { await fetch("https://example.com", { signal: AbortSignal.timeout(4000) }); console.log("open") } catch { console.log("blocked") }'`, 30_000);
      expect(net.stdout.trim()).toBe("blocked");
      expect((await bay.exec("exit 7")).code).toBe(7);
      // Resuming a run finds the same machine.
      const again = await createBay({ driver: "smolvm", repo, stateDir: state, runId, base: "main", image: IMAGE, network: "none" });
      expect((await again.exec("cat src/sub.js")).stdout).toContain("a - b");
    } finally { await bay.destroy(); }
    expect((await sh(["smolvm", "machine", "status", "--name", `tf-${runId}`])).code).not.toBe(0);
    expect(existsSync(bay.workdir)).toBe(false);
  }, 300_000);

  test.skipIf(!HAVE)("a host write is visible to the next exec, even after the guest cached the file", async () => {
    const repo = await demoRepo();
    const state = tmp("tf-smol-");
    const runId = `r-${Date.now().toString(36)}`;
    const bay = await createBay({ driver: "smolvm", repo, stateDir: state, runId, base: "main", image: IMAGE, network: "none" });
    try {
      write(bay.workdir, { "tests/add.test.js": ADD_TEST, "src/math.js": "export const add = (a, b) => a - b;\n" });
      // Each round runs the tests so the guest caches the current math.js, as a verify
      // does, then rewrites it on the host and reads it back in a fresh exec.
      for (let i = 1; i <= 5; i++) {
        const next = i % 2 ? "export const add = (a, b) => a + b;\n" : "export const add = (a, b) => a - b;\n";
        const want = i % 2 ? "a + b" : "a - b";
        await bay.exec("bun test tests >/dev/null 2>&1", 60_000); // warm the guest's cache
        write(bay.workdir, { "src/math.js": next });
        expect((await bay.exec("cat src/math.js", 30_000)).stdout).toContain(want);
        write(bay.workdir, { "src/math.js": next }); // same content again
        expect((await bay.exec("cat src/math.js", 30_000)).stdout).toContain(want);
      }
    } finally { await bay.destroy(); }
  }, 120_000);

  test.skipIf(!HAVE)("an ACP agent really runs in a microVM, and its file writes land in the bay", async () => {
    const repo = await demoRepo();
    const dir = join(import.meta.dir, "fixtures"), fixture = join(dir, "fake-acp-node.mjs");
    const wrap = agentWrap({ cli: "smolvm", image: IMAGE, network: "none", mounts: [`${dir}:${dir}:ro`], env: [] }, repo); // folders only (virtiofs)
    const h = new AcpHarness(ACP_AGENTS["codex-acp"]!, undefined, ["bun", fixture]);
    const r = await h.run({ role: "builder", prompt: "x", workdir: repo, timeoutMs: 120_000, wrap });
    expect(r.summary).toContain("write=ok where=sandbox cwd=same");
    expect(r.ok).toBe(true);
    expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");
  }, 180_000);
});

describe("the Foreman on smolvm", () => {
  test.skipIf(!HAVE)("seal, build, verify inside the microVM, merge: the whole loop", async () => {
    const repo = await demoRepo();
    const cfg = testConfig({ runtime: { driver: "smolvm", image: IMAGE } });
    const ledger = new Ledger(cfg.ledgerPath);
    const seen: string[] = [];
    const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t, n) => {
      seen.push(t.workdir);
      write(t.workdir, { "src/math.js": n === 1 ? "export const add = (a, b) => a - b;\n" : "export const add = (a, b) => a + b;\n" });
    });
    const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) as any });
    const s = await foreman.run(await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests" }));
    expect(s.status).toBe("done");
    expect(s.done.bay.driver).toBe("smolvm");
    expect(s.done.bay.isolated).toBe(true);
    expect(s.done.build.attempts).toBe(2); // the first attempt failed bun test inside the VM
    expect(ledger.events(s.id).some((e) => e.type === "poka.warning" && e.data.id === "PY016")).toBe(false);
    expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");
    expect((await sh(["smolvm", "machine", "status", "--name", `tf-${s.id}`.toLowerCase()])).code).not.toBe(0);
  }, 300_000);
});

describe("smolvm lint", () => {
  test("a file mount is an error; open egress and allow_hosts on another driver are warnings", async () => {
    const { lintConfig: lint } = await import("../src/lint");
    const file = join(tmp(), "creds.json");
    await Bun.write(file, "{}");
    const ids = (raw: any) => lint(normalize(raw, tmp())).filter((f) => f.id === "PY016").map((f) => `${f.level}:${f.message}`);
    const smol = ids({ runtime: { driver: "smolvm", agents: { in_bay: true, mounts: [`${file}:/root/c.json`] } } });
    expect(smol.some((x) => x.startsWith("error:runtime.agents.mounts: smolvm mounts fo"))).toBe(true);
    expect(smol.some((x) => x.startsWith("warn:runtime.agents.allow_hosts is empty"))).toBe(true);
    expect(ids({ runtime: { driver: "smolvm", agents: { in_bay: true, allow_hosts: ["api.anthropic.com"], mounts: [`${tmp()}:/root/x`] } } })).toEqual([]);
    expect(ids({ runtime: { driver: "docker", agents: { allow_hosts: ["api.anthropic.com"] } } }).some((x) => x.includes("enforced by the smolvm"))).toBe(true);
  });
});
