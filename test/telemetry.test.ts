import { expect, test } from "bun:test";
import { Ledger } from "../src/ledger";
import { exportLangfuse, harnessSpans } from "../src/telemetry";

test("Langfuse spans share a stable run ID and omit free-form payloads", async () => {
  const ledger = new Ledger();
  try {
    ledger.append("job", "task.created", { goal: "private goal" });
    for (const ok of [true, false]) ledger.append("job", "harness.result", {
      role: "builder", model: "test", ok, ms: 230, summary: "private summary",
    });
    const spans = harnessSpans(ledger.events("job"));
    expect(spans).toHaveLength(2);
    expect(spans[0]!.traceId).toBe(spans[1]!.traceId);
    expect(spans[0]!.spanId).not.toBe(spans[1]!.spanId);
    expect(spans.map(s => s.status.code)).toEqual([1, 2]);
    expect(BigInt(spans[0]!.endTimeUnixNano) - BigInt(spans[0]!.startTimeUnixNano)).toBe(230000000n);
    expect(JSON.stringify(spans)).not.toContain("private");
    expect(spans).toEqual(harnessSpans(ledger.events("job")));
    await expect(exportLangfuse(ledger.events(), true)).rejects.toThrow("air-gapped");
  } finally { ledger.close(); }
});
