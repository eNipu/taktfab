import { expect, test } from "bun:test";
import { makeHarness } from "../src/harness";

test("Droid uses the bay wrapper, file tools, and pinned model and effort", async () => {
  const harness = makeHarness("droid@gpt-5:medium");
  expect(harness.family).toBe("openai");
  const result = await harness.run({
    role: "builder",
    workdir: process.cwd(),
    prompt: "Edit one file",
    wrap(command) {
      expect(command).toEqual([
        "droid", "exec", "--output-format", "stream-json", "--auto", "low", "--enabled-tools", "Read,Glob,Grep,LS,Create,Edit",
        "--model", "gpt-5", "--reasoning-effort", "medium", "--", "Edit one file",
      ]);
      return ["echo", [
        JSON.stringify({ type: "system", model: "gpt-5" }),
        JSON.stringify({ type: "completion", result: "edited", usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3 } }),
      ].join("\n")];
    },
  });
  expect(result.ok).toBe(true);
  expect(result.summary.trim()).toBe("edited");
  expect([result.tokensIn, result.tokensOut, result.tokensCached]).toEqual([13, 2, 3]);
});
