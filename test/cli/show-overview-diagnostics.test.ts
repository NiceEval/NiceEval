import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import fc from "fast-check";
import { experimentHost } from "niceeval/experiment/host";
import { narrowInspectionSuccess } from "niceeval/inspection";
import { runHost } from "niceeval/run/host";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { invokeCli, showJsonDocuments } from "../integration/fixtures/judge-harness/harness.ts";
import { createRecordProject } from "../integration/fixtures/record-harness/project.ts";

const ERROR_HEAD = "The provider rejected the request";
const REQUEST_ID = "req_fixture_capacity_123";

describe("saved execution error diagnostics", () => {
  const repetitions = [...new Set([35, ...fc.sample(fc.integer({ min: 35, max: 80 }), { seed: 149, numRuns: 4 })])];
  const cases = repetitions.map((length) => ({
    evalId: `error-${length}`,
    message: `${ERROR_HEAD} ${"🙂 capacity ".repeat(length)}request ${REQUEST_ID}`,
  }));
  const locators = new Map<string, string>();
  let cwd: string;

  beforeAll(async () => {
    cwd = await createRecordProject("niceeval-show-diagnostics-", { held: false });
    await Promise.all([
      writeFile(
        join(cwd, "experiments", "runs.ts"),
        `import { defineExperiment } from "niceeval";
         import adapter from "../adapter.ts";
         export default defineExperiment({ adapter, evals: ${JSON.stringify(cases.map(({ evalId }) => evalId))} });`,
      ),
      ...cases.map(({ evalId, message }) =>
        writeFile(
          join(cwd, "evals", `${evalId}.eval.ts`),
          `import adapter from "../adapter.ts";
           export default adapter.defineEval({ test() { throw new Error(${JSON.stringify(message)}); } });`,
        ),
      ),
    ]);
    const planned = await Effect.runPromise(
      experimentHost.invocation.plan({
        cwd,
        experimentSelector: "runs",
        config: { maxConcurrency: 1 },
        overrides: { rerun: "all" },
      }),
    );
    if (planned.status !== "ready") throw new Error(`Could not plan fixture: ${JSON.stringify(planned)}`);
    const { receipt } = await Effect.runPromise(experimentHost.invocation.run({ plan: planned.plan }));
    const { run } = await Effect.runPromise(runHost.get({ cwd, runId: receipt.createdRunIds[0]! }));
    for (const { evalId, publication } of run.slots) {
      if (publication.state !== "published") throw new Error(`Could not publish ${evalId}`);
      locators.set(evalId, publication.attemptLocator);
    }
  }, 30_000);

  afterAll(async () => {
    if (cwd !== undefined) await rm(cwd, { recursive: true, force: true });
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  // @issue docs/issues/attempt-error-tail.md
  test("human show preserves both ends of the error and displays a diagnostic link", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...cases), async ({ evalId }) => {
        const locator = locators.get(evalId)!;
        const human = await invokeCli(cwd, ["show", locator]);
        expect(human.code, human.stderr).toBe(0);
        expect(human.stdout).toContain("Failure diagnostics");
        expect(human.stdout).toMatch(/Phase\s+eval\.run/u);
        expect(human.stdout).toMatch(/Sections[\s\S]*Diagnostics\s+available/u);
        expect(human.stdout).toContain(`niceeval show ${locator} execution`);
        expect(human.stdout).toContain(ERROR_HEAD);
        expect(human.stdout).toContain(REQUEST_ID);
        expect(human.stdout.replace(/\s+/gu, " ")).toMatch(/\[\d+ bytes omitted\]/u);
        expect(human.stdout).not.toContain("�");
        expect(human.stdout).toMatch(new RegExp(`niceeval show ${locator} diagnostic_\\w+`, "u"));
      }),
      { seed: 149, numRuns: 4, examples: [[cases[0]!]] },
    );
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("JSON show keeps both error ends within the UTF-8 summary budget", async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...cases), async ({ evalId }) => {
        const locator = locators.get(evalId)!;
        const [document] = await showJsonDocuments(cwd, [locator]);
        const overview = narrowInspectionSuccess(document!, "attempt.get");
        if (!overview.success) throw new Error(overview.reason);
        const failure = overview.value.attempt.diagnostics?.items.find((item) => item.kind === "execution-error");
        expect(failure?.summary).toContain(REQUEST_ID);
        expect(failure?.summaryTruncated).toBe(true);
        expect(new TextEncoder().encode(failure?.summary).byteLength).toBeLessThanOrEqual(256);
      }),
      { seed: 149, numRuns: 4, examples: [[cases[0]!]] },
    );
  });

  // @feature docs/feature/inspection/README.md#exact-read-and-comparison
  test("the diagnostic command in human show retrieves the full original error", async () => {
    const { evalId, message } = cases[0]!;
    const locator = locators.get(evalId)!;
    const human = await invokeCli(cwd, ["show", locator]);
    expect(human.code, human.stderr).toBe(0);
    const [, evidence] = new RegExp(`niceeval show ${locator} (diagnostic_\\w+)`, "u").exec(human.stdout) ?? [];
    if (evidence === undefined) throw new Error("Show did not link to the saved diagnostic");
    const [detailDocument] = await showJsonDocuments(cwd, [locator, evidence]);
    const detail = narrowInspectionSuccess(detailDocument!, "attempt.trace.detail");
    if (!detail.success) throw new Error(detail.reason);
    expect(detail.value).toMatchObject({ detail: { kind: "diagnostic", summary: message } });
  });
});
