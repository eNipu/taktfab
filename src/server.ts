// Minimal live cockpit for M0: runs, Jidoka gates, Andon, live ledger events.
// Binds to 127.0.0.1 only. POSTs require an `X-Taktfab: 1` header, which a
// cross-site form cannot send, so other websites cannot approve gates.
import { Commentator } from "./commentator";
import type { Config } from "./config";
import { statusLine } from "./commentator";
import { fitnessRows, summarize } from "./fitness";
import { quotaStatus } from "./quota";
import type { Foreman } from "./foreman";

export function serve(foreman: Foreman, cfg: Config, port = 7070, commentator = new Commentator()) {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const guarded = (req: Request) => req.headers.get("x-taktfab") === "1";

  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    routes: {
      "/": () => new Response(PAGE.replace("{{NAME}}", escapeHtml(cfg.name)), { headers: { "content-type": "text/html; charset=utf-8" } }),
      "/api/state": async () => {
        const runs = foreman.runs().reverse().map((r) => ({
          id: r.id, goal: r.spec.goal, status: r.status, step: r.current, costUsd: r.costUsd, budgetUsd: r.budgetUsd,
          attempts: r.done.build?.attempts ?? null, warnings: r.warnings, error: r.error, driver: r.done.bay?.driver ?? cfg.driver,
          line: r.status === "running" || r.status === "waiting" ? commentator.quick(r, foreman.ledger.events(r.id)) : statusLine(r, foreman.ledger.events(r.id)),
        }));
        const memory = foreman.cortex
          ? { count: foreman.cortex.all().length, dir: foreman.cortex.cfg.dir, pending: (await foreman.cortex.pending()).map((p) => ({ id: p.id, scope: p.memory.scope, role: p.memory.role, text: p.memory.text, why: p.why, by: p.memory.provenance.by, run: p.memory.provenance.run })) }
          : null;
        return json({ name: cfg.name, runs, gates: foreman.openGates(), audit: foreman.ledger.verify(), daily: foreman.daily(), quota: quotaStatus(foreman.ledger, cfg.quotas).filter((q) => q.source === "subscription"), fitness: summarize(fitnessRows(foreman.ledger)), memory, events: foreman.ledger.events().slice(-40).reverse() });
      },
      "/api/memory/:id/:action": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          if (!foreman.cortex) return json({ error: "memory is off" }, 400);
          const { id, action } = req.params;
          try {
            if (action === "accept") return json(await foreman.cortex.accept(id, "cockpit"));
            if (action === "reject") { await foreman.cortex.reject(id); return json({ ok: true }); }
            return json({ error: `unknown action ${action}` }, 404);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/events": (req) => {
        let last = foreman.ledger.events().at(-1)?.seq ?? 0;
        let timer: ReturnType<typeof setInterval>;
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(`retry: 2000\n\n`);
            timer = setInterval(() => {
              const evs = foreman.ledger.events(undefined, last);
              for (const e of evs) { last = e.seq; ctrl.enqueue(`data: ${JSON.stringify({ seq: e.seq, run: e.run, type: e.type })}\n\n`); }
            }, 1000);
            req.signal.addEventListener("abort", () => { clearInterval(timer); try { ctrl.close(); } catch { /* closed */ } });
          },
          cancel() { clearInterval(timer); },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
      },
      "/api/gates/:id/:action": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const { id, action } = req.params;
          try {
            if (action === "approve") { foreman.approve(id, "cockpit").catch((e) => console.error(e)); return json({ ok: true }, 202); }
            if (action === "reject") { foreman.reject(id, "cockpit"); return json({ ok: true }); }
            return json({ error: "unknown action" }, 404);
          } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
        },
      },
      "/api/andon": {
        POST: async (req) => {
          if (!guarded(req)) return json({ error: "missing X-Taktfab header" }, 403);
          const body: any = await req.json().catch(() => ({}));
          if (body.release) {
            foreman.release(body.run, "cockpit");
            for (const r of foreman.runs()) if (r.status === "running") foreman.run(r.id).catch((e) => console.error(e));
          } else foreman.andon(body.run, "cockpit");
          return json({ ok: true });
        },
      },
    },
    fetch: () => new Response("not found", { status: 404 }),
  });
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Taktfab cockpit</title>
<style>
:root{--paper:#F3F1EC;--panel:#FBFAF7;--ink:#141414;--ink2:#3D3B37;--muted:#66625B;--rule:#D6D1C7;--signal:#C93A10;--on-signal:#fff;color-scheme:light}
@media (prefers-color-scheme: dark){:root{--paper:#151411;--panel:#1D1C18;--ink:#ECE8DF;--ink2:#C9C4B9;--muted:#9E998F;--rule:#35332D;--signal:#FF6A3D;--on-signal:#151411;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:14px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}
main{max-width:1200px;margin:0 auto;padding:16px}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;border-bottom:1px solid var(--ink);padding:8px 0 12px}
h1{font-size:18px;margin:0}h2{font:500 11px/1 ui-monospace,monospace;letter-spacing:.08em;text-transform:uppercase;margin:28px 0 8px;border-top:1px solid var(--ink);padding-top:12px}
.mono{font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px}.muted{color:var(--muted)}
.row{display:flex;flex-wrap:wrap;gap:6px 16px;padding:10px 0;border-bottom:1px solid var(--rule);align-items:center}
button{font:inherit;min-height:40px;padding:0 14px;border-radius:4px;border:1px solid var(--ink);background:transparent;color:var(--ink);cursor:pointer}
button.primary{background:var(--ink);color:var(--paper)}button.andon{border-color:var(--signal);color:var(--signal);font-weight:600}
button.andon.on{background:var(--signal);color:var(--on-signal)}button:focus-visible{outline:2px solid var(--signal);outline-offset:2px}
.status{font-family:ui-monospace,monospace;font-size:12px}.s-waiting,.s-failed,.s-stopped{color:var(--signal)}
.grow{flex:1 1 280px;min-width:0}.empty{padding:12px 0;color:var(--muted)}
</style></head><body><main>
<header><div><h1>taktfab · {{NAME}}</h1><div class="mono muted" id="audit">audit chain: …</div></div>
<button class="andon" id="andon" onclick="andon()">Andon · stop the line</button></header>
<h2>Jidoka · waiting on you</h2><div id="gates"></div>
<h2>Runs</h2><div id="runs"></div>
<h2>Fitness ledger · which agent wins which task</h2><div class="mono muted" id="daily"></div><div id="quota"></div><div id="fitness"></div>
<h2>Memory · what the factory remembers</h2><div class="mono muted" id="memcount"></div><div id="memory"></div>
<h2>Live ledger</h2><div id="events"></div>
</main>
<script>
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
let stopped = false;
async function load() {
  const s = await (await fetch("/api/state")).json();
  document.getElementById("audit").textContent = "audit chain: " + (s.audit.ok ? "verified · " + s.audit.count + " events" : "BROKEN at " + s.audit.brokenAt);
  stopped = s.runs.some(r => r.status === "stopped");
  const a = document.getElementById("andon"); a.classList.toggle("on", stopped); a.textContent = stopped ? "Resume the line" : "Andon · stop the line";
  document.getElementById("gates").innerHTML = s.gates.length ? s.gates.map(g => '<div class="row"><span class="mono">' + esc(g.kind) + ' · risk ' + esc(g.risk ?? "—") + '</span><span class="grow">' + esc(g.title) + (g.reasons?.length ? '<br><span class="muted">' + esc(g.reasons.join(" · ")) + '</span>' : '') + '</span><button class="primary" onclick="act(\\'' + g.id + '\\',\\'approve\\')">Approve</button><button onclick="act(\\'' + g.id + '\\',\\'reject\\')">Reject</button></div>').join("") : '<div class="empty">Nothing is waiting on you.</div>';
  document.getElementById("runs").innerHTML = s.runs.length ? s.runs.map(r => '<div class="row"><span class="mono">' + esc(r.id) + '</span><span class="grow">' + esc(r.goal) + (r.error ? '<br><span class="s-failed">' + esc(r.error) + '</span>' : '') + (r.line ? '<br><span class="muted">' + esc(r.line) + '</span>' : '') + (r.warnings.length ? '<br><span class="muted">' + esc(r.warnings.join(" · ")) + '</span>' : '') + '</span><span class="status s-' + r.status + '">' + esc(r.status) + (r.step ? " · " + esc(r.step) : "") + '</span><span class="mono muted">$' + r.costUsd.toFixed(2) + ' / $' + r.budgetUsd.toFixed(2) + (r.attempts ? ' · ' + r.attempts + ' attempt' + (r.attempts > 1 ? 's' : '') : '') + ' · ' + esc(r.driver) + '</span></div>').join("") : '<div class="empty">No runs yet. Start one with: tfab task "goal" --repo . --test "bun test tests" --tests tests</div>';
  document.getElementById("daily").textContent = "today " + s.daily.day + ": $" + s.daily.spentUsd.toFixed(2) + " of $" + s.daily.limitUsd.toFixed(2);
  document.getElementById("quota").innerHTML = s.quota.map(q => '<div class="row mono"><span>' + esc(q.pool) + '</span><span class="grow"><span style="display:inline-block;width:160px;height:8px;border:1px solid currentColor;vertical-align:middle"><span style="display:block;height:100%;background:' + (q.limitedUntil ? 'var(--signal)' : 'currentColor') + ';width:' + (q.limitedUntil ? 100 : q.remaining === undefined ? 0 : Math.round((1 - q.remaining) * 100)) + '%"></span></span> ' + (q.limitedUntil ? 'limited until ' + esc(new Date(q.limitedUntil).toLocaleTimeString()) : q.remaining === undefined ? q.used.runs + ' run(s) this window, limit not learned yet' : Math.round(q.remaining * 100) + '% left') + '</span><span class="muted">' + (q.resetsAt ? 'resets ' + esc(new Date(q.resetsAt).toLocaleTimeString()) : '') + '</span></div>').join("");
  document.getElementById("fitness").innerHTML = s.fitness.length ? s.fitness.map(a => '<div class="row mono"><span>' + esc(a.role) + '</span><span>' + esc(a.bucket) + '</span><span class="grow">' + esc(a.arm) + '</span><span>reward ' + (a.n ? a.meanReward.toFixed(2) : "—") + ' over ' + a.n + (a.pending ? ' (+' + a.pending + ' pending)' : '') + '</span><span class="muted">$' + a.costPerTask.toFixed(2) + '/task</span></div>').join("") : '<div class="empty">No agent runs yet.</div>';
  document.getElementById("memcount").textContent = s.memory ? s.memory.count + " memories in " + s.memory.dir + (s.memory.pending.length ? " · " + s.memory.pending.length + " memory PR(s) waiting" : "") : "memory is off";
  document.getElementById("memory").innerHTML = s.memory && s.memory.pending.length ? s.memory.pending.map(m => '<div class="row"><span class="mono">' + esc(m.scope + (m.role ? ":" + m.role : "")) + '</span><span class="grow">' + esc(m.text) + '<br><span class="muted">' + esc(m.why + " · " + m.by + (m.run ? " · " + m.run : "")) + '</span></span><button class="primary" onclick="mem(\\'' + m.id + '\\',\\'accept\\')">Keep</button><button onclick="mem(\\'' + m.id + '\\',\\'reject\\')">Discard</button></div>').join("") : "";
  document.getElementById("events").innerHTML = s.events.map(e => '<div class="row mono"><span class="muted">' + esc(e.ts.slice(11, 19)) + '</span><span>' + esc(e.run) + '</span><span>' + esc(e.type) + '</span><span class="muted grow">' + esc(JSON.stringify(e.data).slice(0, 140)) + '</span></div>').join("");
}
async function mem(id, action) { await fetch("/api/memory/" + id + "/" + action, { method: "POST", headers: { "X-Taktfab": "1" } }); load(); }
async function act(id, action) { await fetch("/api/gates/" + id + "/" + action, { method: "POST", headers: { "X-Taktfab": "1" } }); setTimeout(load, 300); }
async function andon() { await fetch("/api/andon", { method: "POST", headers: { "X-Taktfab": "1", "content-type": "application/json" }, body: JSON.stringify({ release: stopped }) }); load(); }
new EventSource("/api/events").onmessage = () => load();
load();
</script></body></html>`;
