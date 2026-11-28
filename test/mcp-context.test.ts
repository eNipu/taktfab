import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { handle } from "../src/mcp-context";
import { demoRepo, tmp } from "./helpers";

test("request_context: lists one tool, returns matching bay files, logs the request", async () => {
  const repo = await demoRepo();
  const log = join(tmp(), "req.jsonl");
  const init = await handle(repo, log, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  expect(init.result.serverInfo.name).toBe("taktfab");
  expect((await handle(repo, log, { jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools[0].name).toBe("request_context");
  expect(await handle(repo, log, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
  const r = await handle(repo, log, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "request_context", arguments: { what: "src/auth/login.js", why: "need login" } } });
  expect(r.result.content[0].text).toContain("=== src/auth/login.js ===");
  expect(r.result.content[0].text).not.toContain(".git/");
  expect(JSON.parse(readFileSync(log, "utf8").trim())).toMatchObject({ what: "src/auth/login.js", why: "need login", files: expect.arrayContaining(["src/auth/login.js"]) });
});
