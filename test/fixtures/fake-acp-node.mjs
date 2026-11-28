// A fake ACP agent in plain Node, for running inside a stock node image.
// It writes src/math.js through the client and says whether it ran in a sandbox.
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
let next = 100, cwd = "";
const waiting = new Map();
const ask = (method, params) => new Promise((res) => { const id = ++next; waiting.set(id, res); out({ id, method, params }); });
createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (m.id != null && !m.method) { waiting.get(m.id)?.(m); return; }
  if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") { cwd = m.params.cwd; out({ id: m.id, result: { sessionId: "s1" } }); }
  else if (m.method === "session/prompt") {
    const w = await ask("fs/write_text_file", { sessionId: "s1", path: `${cwd}/src/math.js`, content: "export const add = (a, b) => a + b;\n" });
    const where = existsSync("/.dockerenv") || existsSync("/run/smolvm") ? "sandbox" : "host"; // docker, or a smolvm guest
    out({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `write=${w.error ? "error" : "ok"} where=${where} cwd=${process.cwd() === cwd ? "same" : process.cwd()}` } } } });
    out({ id: m.id, result: { stopReason: "end_turn" } });
  }
});
