// A fake ACP agent for tests. FAKE_ACP picks its behaviour:
//   build   write src/math.js through the client, probe the bay's walls, end the turn
//   auth    refuse session/new as not signed in
//   hang    never answer the prompt
//   refuse  end the turn with stopReason "refusal"
// It reports what the client answered in its message text. FAKE_REPORTED, if
// set, is the model it names in usage_update, as claude-agent-acp does.
const mode = process.env.FAKE_ACP ?? "build";
const GOOD = "export const add = (a, b) => a + b;\n";
let next = 1000;
const waiting = new Map<number, (m: any) => void>();
const out = (m: any) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const ask = (method: string, params: any) => new Promise<any>((res) => { const id = ++next; waiting.set(id, res); out({ id, method, params }); });
const say = (sessionId: string, text: string) =>
  out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const answer = (r: any) => (r.error ? `error(${r.error.message.slice(0, 40)})` : "ok");

async function prompt(id: number, p: any) {
  const sid = p.sessionId;
  if (mode === "hang") return;
  if (mode === "refuse") return out({ id, result: { stopReason: "refusal" } });
  out({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "write", kind: "edit" } } });
  const w = await ask("fs/write_text_file", { sessionId: sid, path: `${cwd}/src/math.js`, content: GOOD });
  const r = await ask("fs/read_text_file", { sessionId: sid, path: `${cwd}/src/math.js` });
  const escape = await ask("fs/write_text_file", { sessionId: sid, path: `${cwd}/../escape.txt`, content: "x" });
  const hook = await ask("fs/write_text_file", { sessionId: sid, path: `${cwd}/.git/hooks/pre-commit`, content: "x" });
  const opts = [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }];
  const edit = await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "t2", title: "edit math", kind: "edit", locations: [{ path: `${cwd}/src/math.js` }] }, options: opts });
  const exec = await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "t3", title: "rm -rf /", kind: "execute" }, options: opts });
  const far = await ask("session/request_permission", { sessionId: sid, toolCall: { toolCallId: "t4", title: "edit etc", kind: "edit", locations: [{ path: "/etc/hosts" }] }, options: opts });
  const term = await ask("terminal/create", { sessionId: sid, command: "ls" });
  say(sid, `write=${answer(w)} read=${r.result?.content === GOOD ? "same" : "differs"} escape=${answer(escape)} hook=${answer(hook)} `);
  say(sid, `edit=${edit.result.outcome.optionId} exec=${exec.result.outcome.optionId} far=${far.result.outcome.optionId} term=${answer(term)} mode=${chosen} model=${model} meta=${JSON.stringify(meta ?? null)}`);
  const reported = process.env.FAKE_REPORTED ? { _meta: { "_claude/model": process.env.FAKE_REPORTED } } : {};
  out({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.25, currency: "USD" }, ...reported } } });
  out({ id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } } });
}

let cwd = "";
let meta: any;
let chosen = "read-only";
let model = process.env.FAKE_MODEL ?? "fake-1";
let buf = "";
process.stdout.write("not json: some agents log to stdout\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += new TextDecoder().decode(chunk);
  let n: number;
  while ((n = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, n));
    buf = buf.slice(n + 1);
    if (m.id != null && !m.method) { waiting.get(m.id)?.(m); waiting.delete(m.id); continue; }
    if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    else if (m.method === "session/new") {
      cwd = m.params.cwd;
      meta = m.params._meta;
      if (mode === "auth") out({ id: m.id, error: { code: -32000, message: "Authentication required" } });
      else out({ id: m.id, result: {
        sessionId: "s1",
        modes: { currentModeId: "read-only", availableModes: [{ id: "read-only" }, { id: "auto" }, { id: "full-access" }] },
        configOptions: [{ id: "model", category: "model", type: "select", currentValue: model, options: [{ value: "fake-1" }, { value: "fake-2" }] }],
      } });
    } else if (m.method === "session/set_config_option") {
      model = m.params.value;
      out({ id: m.id, result: {} });
    } else if (m.method === "session/set_mode") {
      chosen = m.params.modeId;
      out({ id: m.id, result: {} });
    } else if (m.method === "session/prompt") void prompt(m.id, m.params);
    else if (m.method === "session/cancel") out({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cancelled" } } } });
  }
}
