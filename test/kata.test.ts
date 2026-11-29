import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Foreman } from "../src/foreman";
import { agentWrap, createBay, driverAvailable, kataConfig, reopenBay, writeKataBundle } from "../src/bay";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { normalize } from "../src/config";
import { lintConfig } from "../src/lint";
import { ADD_TEST, demoRepo, testConfig, tmp, write } from "./helpers";

// A fake kata-runtime on PATH: it keeps per-container state in $FAKE_KATA_STATE and
// runs exec/run commands on the HOST inside the bundle's /work mount source, so the
// whole driver is testable without KVM. State files are JSON: { status, bundle, work }.
const FAKE = `#!${process.execPath}
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
const S = process.env.FAKE_KATA_STATE!;
mkdirSync(S, { recursive: true });
const args = process.argv.slice(2);
const cmd = args[0];
const fail = (m) => { console.error(m); process.exit(1); };
if (cmd === "--version") { console.log("kata-runtime 3.1.0 (fake)"); process.exit(0); }
const stateFile = (id) => S + "/" + id + ".json";
if (cmd === "state") { const f = stateFile(args[1]); if (!existsSync(f)) process.exit(1); console.log(readFileSync(f, "utf8")); process.exit(0); }
if (cmd === "create") {
  let bundle = "", id = "";
  for (let i = 1; i < args.length; i++) { if (args[i] === "--bundle") bundle = args[++i]; else id = args[i]; }
  const cfg = JSON.parse(readFileSync(bundle + "/config.json", "utf8"));
  const work = cfg.mounts.find((m) => m.destination === "/work")?.source;
  writeFileSync(stateFile(id), JSON.stringify({ status: "created", bundle, work }));
  process.exit(0);
}
if (cmd === "start") { const st = JSON.parse(readFileSync(stateFile(args[1]), "utf8")); st.status = "running"; writeFileSync(stateFile(args[1]), JSON.stringify(st)); process.exit(0); }
if (cmd === "delete") { const id = args[args.length - 1]; rmSync(stateFile(id), { force: true }); process.exit(0); }
if (cmd === "exec" || cmd === "run") {
  let id = "", bundle = "";
  for (let i = 1; i < args.length; i++) { if (args[i] === "--bundle") bundle = args[++i]; else if (!id && args[i] !== "--force") id = args[i]; }
  const st = JSON.parse(readFileSync(stateFile(id), "utf8"));
  const cfg = JSON.parse(readFileSync(bundle || st.bundle + "/config.json", "utf8"));
  const c = cmd === "exec" ? args[args.length - 1].replace("cd /work && ", "") : cfg.process.args.slice(2).join(" ");
  const p = Bun.spawn(["sh", "-c", c], { cwd: st.work, stdout: "inherit", stderr: "inherit" });
  process.exit(await p.exited);
}
fail("fake kata-runtime: unknown command " + cmd);
`;

function fakeKata() {
  const dir = tmp("kata-bin-");
  write(dir, { "kata-runtime": FAKE });
  chmodSync(join(dir, "kata-runtime"), 0o755);
  process.env.FAKE_KATA_STATE = join(dir, "state");
  const oldPath = process.env.PATH ?? "";
  process.env.PATH = `${dir}:${dirname(process.execPath)}:${oldPath}`;
  return { dir, restore: () => { process.env.PATH = oldPath; } };
}

function rootfs(): string {
  const r = tmp("kata-rootfs-");
  write(r, { "bin/sh": "", "README": "fake rootfs" });
  return r;
}

describe("kata driver: config, availability, OCI bundle", () => {
  test("driver kata is a valid driver", () => {
    const c = normalize({ runtime: { driver: "kata" } }, tmp());
    expect(c.driver).toBe("kata");
  });

  test("driverAvailable: kata-runtime on PATH (and /dev/kvm on Linux)", async () => {
    const fake = fakeKata();
    try {
      const a = await driverAvailable("kata");
      expect(a.ok).toBe(true);
      expect(a.detail).toContain("kata-runtime");
    } finally { fake.restore(); }
    const none = await driverAvailable("kata");
    if (process.platform === "linux" && !existsSync("/dev/kvm")) expect(none.ok).toBe(false);
    else expect(none.ok).toBe(false); // no kata-runtime on the real PATH in this environment
  });

  test("kataConfig: clone bind-mounted at the same host path, network namespace (fail-closed)", () => {
    const spec = kataConfig("/rootfs", "/bays/r-1", ["/bin/sh", "-c", "sleep infinity"]);
    expect(spec.root.path).toBe("/rootfs");
    const work = spec.mounts.find((m: any) => m.destination === "/work");
    expect(work).toMatchObject({ type: "bind", source: "/bays/r-1" });
    expect(spec.linux.namespaces.some((n: any) => n.type === "network")).toBe(true);
    expect(spec.process.cwd).toBe("/work");
  });

  test("writeKataBundle refuses an image that is not a rootfs directory", () => {
    const bundle = join(tmp(), "b");
    expect(() => writeKataBundle(bundle, kataConfig("/does/not/exist", "/w", ["true"]))).toThrow(/rootfs directory/);
    writeKataBundle(bundle, kataConfig(rootfs(), "/w", ["true"]));
    expect(JSON.parse(readFileSync(join(bundle, "config.json"), "utf8")).ociVersion).toBe("1.0.2");
  });

  test("agent wrap: one throwaway microVM per call, bundle cleaned up after run", () => {
    const rf = rootfs();
    const wd = tmp("kata-wd-");
    const w = agentWrap({ cli: "kata", image: rf, network: "bridge", mounts: ["/creds:/root/.creds:ro"], env: ["API_KEY"] }, wd);
    const cmd = w(["claude", "-p", "hi"]);
    expect(cmd[0]).toBe("sh");
    expect(cmd[2]).toContain("kata-runtime run --bundle");
    expect(cmd[2]).toContain("kata-runtime delete --force");
    expect(cmd[2]).toContain("rm -rf");
    const bundle = /kata-runtime run --bundle '([^']+)'/.exec(cmd[2])![1]!;
    const spec = JSON.parse(readFileSync(join(bundle, "config.json"), "utf8"));
    expect(spec.process.args).toEqual(["/bin/sh", "-c", "claude -p hi"]);
    expect(spec.mounts.find((m: any) => m.destination === "/root/.creds")).toMatchObject({ source: "/creds", options: ["rw", "bind", "ro"] });
    expect(spec.mounts.find((m: any) => m.destination === "/work").source).toBe(wd);
    // env is NOT written into the bundle (no secrets on disk)
    expect(JSON.stringify(spec)).not.toContain("API_KEY=");
  });
});

describe("kata driver: bay lifecycle with a fake kata-runtime", () => {
  test("create → exec lands in the bay clone → resume → destroy removes everything", async () => {
    const fake = fakeKata();
    try {
      const repo = await demoRepo();
      const state = tmp("tf-kata-");
      const rf = rootfs();
      const runId = "r-kata1";
      const bay = await createBay({ driver: "kata", repo, stateDir: state, runId, base: "main", image: rf, network: "none" });
      try {
        expect(bay.driver).toBe("kata");
        expect(bay.isolated).toBe(true);
        const bundle = join(state, "bays", `tf-${runId}.bundle`);
        expect(existsSync(join(bundle, "config.json"))).toBe(true);
        const r = await bay.exec("echo 'export const sub = (a, b) => a - b;' > src/sub.js && pwd", 30_000);
        expect(r.code).toBe(0);
        expect(readFileSync(join(bay.workdir, "src/sub.js"), "utf8")).toContain("a - b");
        expect((await bay.exec("exit 7")).code).toBe(7);
        // resume: same VM (state running), no re-create
        const again = await createBay({ driver: "kata", repo, stateDir: state, runId, base: "main", image: rf, network: "none" });
        expect((await again.exec("cat src/sub.js")).stdout).toContain("a - b");
        // fork-style reopen under a new run id
        const forked = reopenBay("r-kata2", runId, { path: bay.workdir, branch: bay.branch, driver: "kata" });
        expect((await forked.exec("cat src/sub.js")).stdout).toContain("a - b");
      } finally {
        await bay.destroy();
      }
      expect(existsSync(join(state, "bays", `tf-${runId}.bundle`))).toBe(false);
      expect(existsSync(bay.workdir)).toBe(false);
      expect(existsSync(join(process.env.FAKE_KATA_STATE!, `tf-${runId}.json`))).toBe(false);
    } finally { fake.restore(); }
  }, 60_000);

  test("the Foreman runs the whole loop on kata: seal, build, verify, merge", async () => {
    const fake = fakeKata();
    try {
      const repo = await demoRepo();
      const rf = rootfs();
      const cfg = testConfig({ runtime: { driver: "kata", image: rf } });
      const ledger = new Ledger(":memory:");
      const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
      const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t, n) =>
        write(t.workdir, { "src/math.js": n === 1 ? "export const add = (a, b) => a - b;\n" : "export const add = (a, b) => a + b;\n" }));
      const foreman = new Foreman(ledger, cfg, { harness: (role) => (role === "tester" ? tester : builder) as any });
      const s = await foreman.run(await foreman.start({ goal: "Make add() return the sum", repo, testCmd: "bun test tests", testDir: "tests" }));
      expect(s.status).toBe("done");
      expect(s.done.bay.driver).toBe("kata");
      expect(s.done.bay.isolated).toBe(true);
      expect(s.done.build.attempts).toBe(2);
      expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");
      expect(ledger.verify().ok).toBe(true);
    } finally { fake.restore(); }
  }, 120_000);
});

describe("kata lint", () => {
  test("network settings are fail-closed warnings; allow_hosts is ignored; in_bay is fine", () => {
    const ids = (raw: any) => lintConfig(normalize(raw, tmp())).filter((f) => f.id === "PY016").map((f) => `${f.level}:${f.message}`);
    const kata = ids({ runtime: { driver: "kata", defaults: { network: "open" }, agents: { in_bay: true, allow_hosts: ["api.anthropic.com"] } } });
    expect(kata.some((x) => x.startsWith("warn:") && x.includes("fail-closed"))).toBe(true);
    expect(kata.some((x) => x.includes("ignored by the kata driver"))).toBe(true);
    expect(kata.some((x) => x.includes("agents still run on this machine"))).toBe(false);
    expect(ids({ runtime: { driver: "docker", agents: { allow_hosts: ["api.anthropic.com"] } } }).some((x) => x.includes("enforced by the smolvm driver only"))).toBe(true);
  });
});
