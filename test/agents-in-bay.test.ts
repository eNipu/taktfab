import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ACP_AGENTS, AcpHarness } from "../src/acp";
import { agentWrap } from "../src/bay";
import { normalize } from "../src/config";
import { sh } from "../src/proc";
import { demoRepo, tmp } from "./helpers";

const IMAGE = "node:22-alpine"; // already present on machines that have it; never pulled by this test
const HAVE = (await sh(["docker", "image", "inspect", IMAGE], { timeoutMs: 10_000 })).code === 0;

describe("agents in their own container", () => {
  test("the wrap: same-path bay mount, network, your mounts and env, then the command", () => {
    process.env.HOME = process.env.HOME ?? "/home/x";
    const w = agentWrap({ cli: "docker", image: "img:1", network: "bridge", mounts: ["~/.codex:/root/.codex"], env: ["OPENAI_API_KEY"] }, "/bays/r-1", ["/src:/src:ro"]);
    expect(w(["codex", "exec", "hi"])).toEqual(["docker", "run", "--rm", "-i", "--init", "--network", "bridge", "-v", "/bays/r-1:/bays/r-1", "-w", "/bays/r-1",
      "-v", `${process.env.HOME}/.codex:/root/.codex`, "-v", "/src:/src:ro", "-e", "OPENAI_API_KEY", "img:1", "codex", "exec", "hi"]);
  });

  test("config: off by default; image, network, mounts and env from runtime.agents", () => {
    expect(normalize({}, tmp()).agents).toEqual({ inBay: false, image: "taktfab/agents:local", network: "bridge", mounts: [], env: [], allowHosts: [] });
    expect(normalize({ runtime: { agents: { in_bay: true, image: "x", network: "none", mounts: ["a:b"], env: ["K"], allow_hosts: ["api.anthropic.com"] } } }, tmp()).agents)
      .toEqual({ inBay: true, image: "x", network: "none", mounts: ["a:b"], env: ["K"], allowHosts: ["api.anthropic.com"] });
  });

  test.skipIf(!HAVE)("an ACP agent really runs in a container, and its file writes land in the bay", async () => {
    const repo = await demoRepo();
    const fixture = join(import.meta.dir, "fixtures", "fake-acp-node.mjs");
    const wrap = agentWrap({ cli: "docker", image: IMAGE, network: "none", mounts: [`${fixture}:${fixture}:ro`], env: [] }, repo);
    const h = new AcpHarness(ACP_AGENTS["codex-acp"]!, undefined, ["node", fixture]);
    const r = await h.run({ role: "builder", prompt: "x", workdir: repo, timeoutMs: 60_000, wrap });
    expect(r.summary).toContain("write=ok where=sandbox cwd=same");
    expect(r.ok).toBe(true);
    expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");
  }, 90_000);
});
