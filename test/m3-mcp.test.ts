import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { Foreman } from "../src/foreman";
import { Scripted } from "../src/harness";
import { Ledger } from "../src/ledger";
import { handleMessage, serveStdio, type McpDeps } from "../src/mcp-server";
import { ADD_TEST, demoRepo, testConfig, write } from "./helpers";

function deps(overrides: any = {}): McpDeps {
  const cfg = testConfig({ gates: { G2_merge: { when: "risk < 30" }, G4_external: { approve: "human", always: true } }, growth: { enabled: true }, ...overrides });
  const ledger = new Ledger(":memory:");
  const foreman = new Foreman(ledger, cfg);
  return { foreman, cfg, ledger, growth: null };
}

const rpc = (d: McpDeps, id: number, method: string, params?: any) =>
  handleMessage(d, JSON.stringify({ jsonrpc: "2.0", id, method, params })).then((r) => (r ? JSON.parse(r) : null));

describe("tfab mcp serve (Superplane integration)", () => {
  test("initialize handshake, tools/list, ping, notifications are null", async () => {
    const d = deps();
    const init = await rpc(d, 1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "superplane", version: "1.0" } });
    expect(init.result.serverInfo.name).toBe("taktfab");
    expect(init.result.capabilities.tools).toBeTruthy();
    const list = await rpc(d, 2, "tools/list");
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).toEqual(["tfab_task", "tfab_status", "tfab_gates", "tfab_approve", "tfab_reject", "tfab_growth", "tfab_verify"]);
    expect(list.result.tools.find((t: any) => t.name === "tfab_task").inputSchema.required).toEqual(["goal", "test", "tests"]);
    expect((await rpc(d, 3, "ping")).result).toEqual({});
    expect(await handleMessage(d, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).toBeNull();
    expect((await rpc(d, 4, "no/such_method")).error.code).toBe(-32601);
    expect(JSON.parse((await handleMessage(d, "not json"))!).error.code).toBe(-32700);
  });

  test("tools/call tfab_task runs the whole loop; tfab_status and tfab_verify read it back", async () => {
    const repo = await demoRepo();
    const cfg = testConfig({ gates: { G2_merge: { when: "risk < 30" } } });
    const ledger = new Ledger(":memory:");
    const tester = new Scripted("scripted:tester:openai", "openai", (t) => write(t.workdir, { "tests/add.test.js": ADD_TEST }));
    const builder = new Scripted("scripted:builder:anthropic", "anthropic", (t) => write(t.workdir, { "src/math.js": "export const add = (a, b) => a + b;\n" }));
    const d: McpDeps = { foreman: new Foreman(ledger, cfg, { harness: (r) => (r === "tester" ? tester : builder) as any }), cfg, ledger, growth: null };

    const t = await rpc(d, 1, "tools/call", { name: "tfab_task", arguments: { goal: "Make add() return the sum", test: "bun test tests", tests: "tests", repo } });
    const run = JSON.parse(t.result.content[0].text);
    expect(run.status).toBe("done");
    expect(readFileSync(join(repo, "src/math.js"), "utf8")).toContain("a + b");

    const st = await rpc(d, 2, "tools/call", { name: "tfab_status", arguments: {} });
    expect(JSON.parse(st.result.content[0].text).runs[0].id).toBe(run.run);
    const v = await rpc(d, 3, "tools/call", { name: "tfab_verify", arguments: {} });
    expect(JSON.parse(v.result.content[0].text).ok).toBe(true);
    const bad = await rpc(d, 4, "tools/call", { name: "tfab_nope", arguments: {} });
    expect(bad.error.code).toBe(-32602);
    const missing = await rpc(d, 5, "tools/call", { name: "tfab_task", arguments: { goal: "x" } });
    expect(JSON.parse(missing.result.content[0].text).error).toContain("need goal");
  }, 60_000);

  test("gates: a waiting G2 is listed, approved via MCP, and G4 outbound flows through the same tools", async () => {
    const d = deps();
    const { ledger, foreman } = d;
    ledger.append("r_mcp1", "task.created", { spec: { goal: "g", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
    ledger.append("r_mcp1", "gate.opened", { gate: "g2-mcp1", kind: "G2", title: "Merge g", risk: 12 });
    const gates = await rpc(d, 1, "tools/call", { name: "tfab_gates", arguments: {} });
    expect(JSON.parse(gates.result.content[0].text).map((g: any) => g.id)).toEqual(["g2-mcp1"]);
    const ap = await rpc(d, 2, "tools/call", { name: "tfab_approve", arguments: { gate: "g2-mcp1" } });
    expect(JSON.parse(ap.result.content[0].text).status).toBe("approved");
    expect(ledger.eventsOfType(["gate.approved"]).length).toBe(1);
    // G4 path: a growth outbound gate is equally rejectable from the MCP client,
    // and rejecting it must not add a run.failed (unlike G2/G-sec rejects)
    ledger.append("r_mcp1", "gate.opened", { gate: "g4-mcp1", kind: "G4", title: "Publish to social: x" });
    const failedBefore = ledger.eventsOfType(["run.failed"]).length;
    const rej = await rpc(d, 3, "tools/call", { name: "tfab_reject", arguments: { gate: "g4-mcp1", reason: "off-brand" } });
    expect(JSON.parse(rej.result.content[0].text).status).toBe("rejected");
    expect(ledger.eventsOfType(["run.failed"]).length).toBe(failedBefore);
  });

  test("tfab_growth reports drafts and the outbound queue", async () => {
    const cfg = testConfig({ gates: { G4_external: { approve: "human", always: true } }, growth: { enabled: true } });
    const ledger = new Ledger(":memory:");
    const { GrowthLine } = await import("../src/growth");
    const growth = new GrowthLine(ledger, cfg, { send: () => {} });
    const d: McpDeps = { foreman: new Foreman(ledger, cfg), cfg, ledger, growth };
    ledger.append("r_g", "task.created", { spec: { goal: "Ship #1", repo: ".", testCmd: "t", testDir: "test" }, base: "main", budgetUsd: 3 });
    ledger.append("r_g", "step.done", { step: "merge", commit: "abc123", branch: "b" });
    ledger.append("r_g", "run.done", {});
    await growth.settled();
    growth.publishDraft("r_g", "social");
    const r = await rpc(d, 1, "tools/call", { name: "tfab_growth", arguments: {} });
    const data = JSON.parse(r.result.content[0].text);
    expect(data.drafts.length).toBe(1);
    expect(data.outbound.length).toBe(1);
    expect(data.outbound[0].status).toBe("requested");
    growth.close();
  });

  test("serveStdio: newline-delimited JSON-RPC round-trip over streams", async () => {
    const d = deps();
    const enc = new TextEncoder();
    const input = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n"));
        c.enqueue(enc.encode(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n"));
        c.close();
      },
    });
    const out: string[] = [];
    await serveStdio(d, input, (s) => out.push(s));
    expect(out.length).toBe(2);
    expect(JSON.parse(out[0]).result.serverInfo.name).toBe("taktfab");
    expect(JSON.parse(out[1]).result.tools.length).toBe(7);
  });
});
