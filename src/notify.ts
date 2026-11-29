// Approval notifications (gates.channels: mobile_push, …). Every gate.opened
// — G2 merge, G4 outbound, budgets, security — pushes to the configured ntfy
// topic, so a gate can be approved from a phone: the notification's Click URL
// opens the cockpit, where approve/reject is one tap. The push itself carries
// no secrets and cannot approve anything; only the cockpit (X-Taktfab header)
// or `tfab approve` can.
import type { Config } from "./config";
import { redact } from "./guards";
import type { Ledger, LedgerEvent } from "./ledger";

export class Notifier {
  private pending = new Set<Promise<unknown>>();
  private off: () => void;

  constructor(public ledger: Ledger, public cfg: Config) {
    this.off = ledger.subscribe((e) => {
      if (e.type === "gate.opened") {
        const p = this.gate(e).finally(() => this.pending.delete(p));
        this.pending.add(p);
      }
    });
  }

  close() { this.off(); }

  /** Resolves when every notification started so far has finished. */
  async settled(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private async gate(e: LedgerEvent): Promise<void> {
    const n = this.cfg.notify.ntfy;
    if (!n) return;
    const d = e.data;
    const click = n.click ?? "http://127.0.0.1:7070";
    const headers: Record<string, string> = {
      title: `${d.kind} gate: ${String(d.title).slice(0, 90)}`,
      tags: "rotating_light",
      priority: "high",
      click,
    };
    if (n.token) headers.authorization = `Bearer ${n.token}`;
    const body = `${d.title}\n${(d.reasons ?? []).join("\n")}\nrun ${e.run} · gate ${d.gate}\napprove: tfab approve ${d.gate} · or one tap in the cockpit (${click})`;
    try {
      const res = await fetch(`${n.url.replace(/\/$/, "")}/${n.topic}`, { method: "POST", headers, body });
      const err = res.ok ? undefined : redact((await res.text()).slice(0, 200));
      this.ledger.append(e.run, res.ok ? "notify.sent" : "notify.failed", { channel: "ntfy", gate: d.gate, ...(err ? { status: res.status, error: err } : {}) });
    } catch (err: any) {
      this.ledger.append(e.run, "notify.failed", { channel: "ntfy", gate: d.gate, error: redact(String(err?.message ?? err)) });
    }
  }
}
