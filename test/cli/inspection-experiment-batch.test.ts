import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import fc from "fast-check";
import { afterAll, beforeAll, expect, test } from "vitest";
import { runCliInProcess } from "../../packages/niceeval/src/cli/in-process.ts";
import { createExperimentBatch, withSlowAttachmentReads } from "../integration/fixtures/record-harness/experiment-batch.ts";

let batch: Awaited<ReturnType<typeof createExperimentBatch>>;

beforeAll(async () => {
  batch = await createExperimentBatch();
}, 20_000);

afterAll(async () => {
  if (batch !== undefined) await rm(batch.cwd, { recursive: true, force: true });
});

// @feature docs/feature/inspection/README.md#exact-read-and-comparison
test.each(["exp:more", "runs"])("show %s does not evaluate an unrelated, unrecorded Experiment", async (target) => {
  const unrelated = join(batch.cwd, "experiments", "unrelated.ts");
  await writeFile(unrelated, 'throw new Error("Unrelated Experiment was evaluated");\n');
  try {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const code = await runCliInProcess({
      argv: target === "runs" ? ["show", "runs", "--json"] : ["show", target],
      cwd: batch.cwd,
      env: { NO_COLOR: "1" },
      stdin: Readable.from([]),
      stdout,
      stderr,
    });
    expect(code, stderr.read()?.toString()).toBe(0);
    const output = stdout.read()?.toString() ?? "";
    if (target === "runs") {
      const page = JSON.parse(output);
      expect(page.operation).toBe("run.list");
      expect(page.runs.map((run: { experimentId: string }) => run.experimentId).sort()).toEqual(["more", "runs"]);
    } else {
      expect(output).toContain(batch.locators.get("more/second"));
      expect(output).not.toContain(batch.locators.get("more/first"));
    }
  } finally {
    await rm(unrelated);
  }
});

// @feature docs/feature/inspection/README.md#exact-read-and-comparison
test.each([["more"], ["runs", "more"]].map((ids) => ({ ids })))(
  "shows selected published results across Runs when attachment reads span a deadline ($ids)",
  async ({ ids }) => {
    const size = ids.length;
    await fc.assert(
      fc.asyncProperty(fc.shuffledSubarray(["runs", "more"], { minLength: size, maxLength: size }), fc.boolean(), async (experimentIds, includeHistory) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const code = await withSlowAttachmentReads(() =>
          runCliInProcess({
            argv: ["show", ...experimentIds.map((id) => `exp:${id}`), ...(includeHistory ? ["--include-history"] : [])],
            cwd: batch.cwd,
            env: { NO_COLOR: "1" },
            stdin: Readable.from([]),
            stdout,
            stderr,
          }),
        );
        expect(code, stderr.read()?.toString()).toBe(0);
        const output = stdout.read()?.toString() ?? "";
        for (const [position, locator] of batch.locators) {
          const requested = experimentIds.some((id) => position.startsWith(`${id}/`));
          expect(output.includes(locator)).toBe(requested && (includeHistory || position.endsWith("/second")));
        }
      }),
      { numRuns: 2, seed: 7398, examples: [[ids, false], [ids, true]] },
    );
  },
);
