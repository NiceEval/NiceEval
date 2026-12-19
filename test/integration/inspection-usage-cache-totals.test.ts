import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Effect } from "effect";
import { experimentHost } from "niceeval/experiment/host";
import { decodeInspectionOperation } from "niceeval/inspection";
import { withInspectionQuery, withInspectionReader } from "niceeval/inspection/host";

const config = { maxConcurrency: 2, maxRetries: 0 };

let cwd: string;
let anthropicRunId: string;
let openaiRunId: string;

async function writeProjectFile(root: string, rel: string, content: string) {
  const full = join(root, rel);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content, "utf8");
}

beforeAll(async () => {
  cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-usage-cache-totals-"));

  await writeProjectFile(
    cwd,
    "package.json",
    JSON.stringify({ name: "usage-cache-totals-fixture", private: true, type: "module" }),
  );
  // Anthropic-style disjoint buckets: almost all input in cache-read + cache-write, tiny uncached input
  await writeProjectFile(
    cwd,
    "agents/anthropic-style.ts",
    `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export default defineAgent({
  name: "anthropic-style",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    return {
      status: "completed",
      events: [{ type: "message", role: "assistant", text: "ok:" + input.text }],
      usage: {
        inputTokens: 40,
        cacheReadTokens: 1_500_000,
        cacheCreationTokens: 120_000,
        outputTokens: 6_000,
        requests: 20,
      },
    };
  },
});
`,
  );
  // OpenAI-style disjoint buckets: uncached input + cache-read, no cache-write
  await writeProjectFile(
    cwd,
    "agents/openai-style.ts",
    `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
export default defineAgent({
  name: "openai-style",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    return {
      status: "completed",
      events: [{ type: "message", role: "assistant", text: "ok:" + input.text }],
      usage: {
        inputTokens: 80_000,
        cacheReadTokens: 350_000,
        outputTokens: 2_500,
        requests: 12,
      },
    };
  },
});
`,
  );
  await writeProjectFile(
    cwd,
    "evals/a.eval.ts",
    `import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";
export default defineEval({
  async test(t) {
    const turn = await t.send("task-a");
    t.check(turn.reply, includes("task-a"));
  },
});
`,
  );
  await writeProjectFile(
    cwd,
    "evals/b.eval.ts",
    `import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";
export default defineEval({
  async test(t) {
    const turn = await t.send("task-b");
    t.check(turn.reply, includes("task-b"));
  },
});
`,
  );
  await writeProjectFile(
    cwd,
    "experiments/anthropic.ts",
    `import { defineExperiment } from "niceeval";
import agent from "../agents/anthropic-style.ts";
export default defineExperiment({ adapter: agent });
`,
  );
  await writeProjectFile(
    cwd,
    "experiments/openai.ts",
    `import { defineExperiment } from "niceeval";
import agent from "../agents/openai-style.ts";
export default defineExperiment({ adapter: agent });
`,
  );

  for (const [exp, setRunId] of [
    ["anthropic", (id: string) => (anthropicRunId = id)],
    ["openai", (id: string) => (openaiRunId = id)],
  ] as const) {
    const planned = await Effect.runPromise(
      experimentHost.invocation.plan({ cwd, experimentSelector: exp, config }),
    );
    if (planned.status !== "ready") throw new Error(`Could not plan ${exp}: ${JSON.stringify(planned)}`);
    const executed = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
    expect(executed.receipt.completion).toBe("completed");
    setRunId(executed.receipt.createdRunIds[0]!);
  }
}, 30_000);

afterAll(async () => {
  if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
});

describe("first-principles token totals include cache-read and cache-write buckets", () => {
  test("run.get projects inputTotalTokens, cache buckets, and total tokens consistently across Anthropic and OpenAI bucket shapes", async () => {
    await withInspectionQuery({ cwd }, async (query) => {
      const anthropicOp = decodeInspectionOperation({ kind: "run.get", runId: anthropicRunId });
      if (anthropicOp._tag !== "Success") throw new Error("invalid runId");
      const anthropicDoc = (await query.inspect(anthropicOp.success)) as any;

      // Per-eval expected: inputTotal = 40 + 1_500_000 + 120_000 = 1_620_040; total = 1_626_040
      // Run (2 evals) expected: inputTotal = 3_240_080; uncached = 80; cacheRead = 3_000_000; cacheWrite = 240_000; output = 12_000
      for (const slot of anthropicDoc.run.plannedAttempts) {
        expect(slot.tokens.state).toBe("available");
        expect(slot.tokens.value).toBe(1_626_040);
        expect(slot.usage.totals.inputTotalTokens.value).toBe(1_620_040);
        expect(slot.usage.totals.inputTokens.value).toBe(40);
        expect(slot.usage.totals.cacheReadTokens.value).toBe(1_500_000);
        expect(slot.usage.totals.cacheWriteTokens.value).toBe(120_000);
        expect(slot.usage.totals.outputTokens.value).toBe(6_000);
      }
      expect(anthropicDoc.run.usage.totals.inputTotalTokens.value).toBe(3_240_080);
      expect(anthropicDoc.run.usage.totals.inputTokens.value).toBe(80);
      expect(anthropicDoc.run.usage.totals.cacheReadTokens.value).toBe(3_000_000);
      expect(anthropicDoc.run.usage.totals.cacheWriteTokens.value).toBe(240_000);
      expect(anthropicDoc.run.usage.totals.outputTokens.value).toBe(12_000);

      const openaiOp = decodeInspectionOperation({ kind: "run.get", runId: openaiRunId });
      if (openaiOp._tag !== "Success") throw new Error("invalid runId");
      const openaiDoc = (await query.inspect(openaiOp.success)) as any;

      // Per-eval expected: inputTotal = 80_000 + 350_000 = 430_000; total = 432_500
      for (const slot of openaiDoc.run.plannedAttempts) {
        expect(slot.tokens.state).toBe("available");
        expect(slot.tokens.value).toBe(432_500);
        expect(slot.usage.totals.inputTotalTokens.value).toBe(430_000);
        expect(slot.usage.totals.inputTokens.value).toBe(80_000);
        expect(slot.usage.totals.cacheReadTokens.value).toBe(350_000);
        expect(slot.usage.totals.outputTokens.value).toBe(2_500);
      }
      expect(openaiDoc.run.usage.totals.inputTotalTokens.value).toBe(860_000);
      expect(openaiDoc.run.usage.totals.cacheReadTokens.value).toBe(700_000);
    });
  });

  test("withInspectionReader surfaces total input and disjoint cache buckets on Run and Attempt snapshots", async () => {
    await withInspectionReader({ cwd }, async (reader) => {
      const run = await reader.readRunSnapshot(anthropicRunId);
      expect(run.tokens.input).toBe(3_240_080);
      expect(run.tokens.uncachedInput).toBe(80);
      expect(run.tokens.cacheRead).toBe(3_000_000);
      expect(run.tokens.cacheWrite).toBe(240_000);
      expect(run.tokens.output).toBe(12_000);

      const locator = run.cells[0]!.locator!;
      const detail = await reader.readAttemptDetail(locator);
      expect(detail.tokens.input).toBe(1_620_040);
      expect(detail.tokens.uncachedInput).toBe(40);
      expect(detail.tokens.cacheRead).toBe(1_500_000);
      expect(detail.tokens.cacheWrite).toBe(120_000);
      expect(detail.tokens.output).toBe(6_000);
    });
  });
});
