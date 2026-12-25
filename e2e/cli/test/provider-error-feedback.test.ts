// Regression note: memory/human-error-feedback-folds-provider-messages.md
// rerun: pnpm e2e test --repo cli -- --run test/provider-error-feedback.test.ts

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { cliE2E } from "./context.ts";

const E2B_ERROR_HEAD = "401 Unauthorized — E2B";
const E2B_ERROR_TAIL = "request req_e2b_feedback_123";
const VERCEL_ERROR =
  "403 Forbidden — Vercel rejected the sandbox request because team access is required for request iad1::feedback-456";
const PRIMARY_ERROR_HEAD = "502 Bad Gateway · DOCKER_PROVIDER_TIMEOUT";
const PRIMARY_ERROR_TAIL = "request req_docker_primary_789";
const SECONDARY_ERROR_HEAD = "409 Conflict · DOCKER_BUILD_DENIED";
const SECONDARY_ERROR_TAIL = "request req_docker_secondary_987";

function readReceiptAndNext(output: string, runIds: readonly string[]): string {
  const footer = output.slice(output.lastIndexOf("RECEIPT")).trim();
  const [, printedIds, cutoff, commands] =
    /^RECEIPT (.+?) publicationCutoff (\{[^}]+\}) NEXT (.+)$/u.exec(footer) ?? [];
  if (printedIds === undefined || cutoff === undefined || commands === undefined)
    throw new Error(`Invalid RECEIPT and NEXT panels: ${footer}`);
  const ids = printedIds.split(" ");
  expect([...ids].sort()).toEqual(runIds);
  expect(JSON.parse(cutoff)).toEqual({
    storeGeneration: expect.stringMatching(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u),
    revision: expect.any(Number),
  });
  expect(commands).toContain(`show: niceeval show run:${ids[0]} view: niceeval view run:${ids[0]}`);
  return commands;
}

// @feature docs/feature/experiments/README.md
// @regression memory/human-short-error-and-score-summary.md
// @regression memory/pre-dispatch-run-diagnostics.md

test.concurrent("provider 与 sandbox 错误只展示真实问题并给出所属 details", async () => {
  await cliE2E.case(
    "provider-error-feedback",
    { artifacts: [{ source: ".niceeval", target: ".niceeval", optional: true }] },
    async ({ commands: { niceeval }, paths }) => {
      const fakeBin = join(paths.projectRoot, "fixtures/provider-error-sandbox/bin");
      const providerEnvironment = {
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        DOCKER_DEFAULT_PLATFORM: "linux/amd64",
        XDG_STATE_HOME: join(paths.projectRoot, "state"),
        NICEEVAL_HOME: join(paths.projectRoot, "user"),
        INSTABOX_API_KEY: "fixture-not-a-real-key",
        NODE_OPTIONS: `--import=${pathToFileURL(join(paths.projectRoot, "fixtures/provider-error-sandbox/reject-instabox-allocation.mjs")).href}`,
      };
      const shortError = await niceeval.run(["exp", "short-error", "--rerun", "all"], { env: providerEnvironment });
      expect(shortError.exitCode, shortError.diagnostic()).toBe(1);
      expect(shortError.stderr, shortError.diagnostic()).toBe("");
      const shortOutput = shortError.stdout.replace(/\s+/gu, " ");
      const shortFailures = shortOutput.slice(shortOutput.indexOf("FAILURES"));
      expect
        .soft(shortFailures, shortError.diagnostic())
        .toContain("error: Missing API_KEY; configure the provider before running");
      expect.soft(shortFailures).toContain("2 total · 2 entries");
      expect.soft(shortFailures.match(/error:/gu)).toHaveLength(2);
      expect.soft(shortOutput).toContain("0 scored · 0 skipped · 2 errored · 1 not started");

      const result = await niceeval.run(["exp", "provider-error", "--rerun", "all"], { env: providerEnvironment });

      expect(result.exitCode, result.diagnostic()).toBe(1);
      expect(result.stderr, result.diagnostic()).toBe("");
      const compact = result.stdout.replace(/\s+/gu, " ");
      expect(compact).toContain(`error: ${E2B_ERROR_HEAD}`);
      expect(compact).toContain(E2B_ERROR_TAIL);
      const failurePanel = compact.slice(compact.indexOf("FAILURES"));
      const e2bHumanError = /error: (401 Unauthorized .*?request req_e2b_feedback_123) details:/u.exec(
        failurePanel,
      )?.[1];
      expect(e2bHumanError, result.diagnostic()).toBeTruthy();
      // regression: Human 限额按 UTF-8 bytes 计算，且不在 emoji surrogate pair 中间截断。
      expect(new TextEncoder().encode(e2bHumanError!).byteLength).toBeLessThanOrEqual(240);
      expect(e2bHumanError).not.toContain("�");
      expect.soft(e2bHumanError).toMatch(/\[\d+ bytes omitted\]/u);
      expect(compact).toContain(`error: ${VERCEL_ERROR}`);
      expect(compact).toContain(PRIMARY_ERROR_HEAD);
      expect(compact).toContain(PRIMARY_ERROR_TAIL);
      expect(compact).toContain(SECONDARY_ERROR_HEAD);
      expect(compact).toContain(SECONDARY_ERROR_TAIL);
      expect(compact, result.diagnostic()).toContain("checking build cache");
      expect(compact.match(/checking build cache · docker:dockerfile:greet\/hello · 1 attempt/gu) ?? []).toHaveLength(
        2,
      );
      expect(compact.match(/build failed · docker:dockerfile:greet\/hello · 1 attempt/gu) ?? []).toHaveLength(2);
      expect.soft(compact, result.diagnostic()).toContain("4 attempts not started");
      expect(compact).toContain("Before caches: 0 hit · 0 prepared · 1 degraded · 0 failed (1 total)");
      expect(compact).toContain("error: Instabox allocation failed: HTTP 400, prefix_allocation_failed");
      expect.soft(compact, result.diagnostic()).toContain("req_prefix_capacity_123");
      expect(result.stdout).not.toContain("e2b-cause-secret-must-not-reach-human");
      expect(result.stdout).not.toContain("vercel-cause-secret-must-not-reach-human");
      expect(result.stdout).not.toMatch(/shared failure:|\bBuildKey\b|\btiming node\b|\bfailureId\b|\bcause:|\bfix:/u);

      // Audit all failed Runs after leaving the simulated provider environment.
      const listed = await niceeval.run(["show", "runs", "--include-history", "--json"]);
      expect(listed.exitCode, listed.diagnostic()).toBe(0);
      const runIds = listed.runsList().selection.selectedRunIds;
      expect(runIds).toHaveLength(7);
      const summaries = await Promise.all(
        runIds.map(async (runId) => {
          const queried = await niceeval.run(["show", `run:${runId}`, "--json"]);
          expect(queried.exitCode, queried.diagnostic()).toBe(0);
          return queried.run();
        }),
      );
      expect(summaries).toEqual(
        expect.arrayContaining([expect.objectContaining({ operation: "run.get", issues: [] })]),
      );
      for (const { run: detail } of summaries) {
        const run = detail.value;
        if (run.experimentId === "provider-error/prefix") {
          expect.soft(detail).toMatchObject({
            denominator: { expected: 3, published: 3, missing: 0 },
            diagnostics: [],
          });
          expect(detail.plannedAttempts).toHaveLength(3);
          for (const member of detail.plannedAttempts) {
            expect(member).toMatchObject({
              state: "executed",
              publication: { state: "published", attemptLocator: expect.any(String) },
            });
          }
        }
        if (run.experimentId === "provider-error/before") {
          expect.soft(detail).toMatchObject({
            denominator: { expected: 2, published: 0, missing: 2 },
            diagnostics: [
              expect.objectContaining({
                code: "experiment-setup-failed",
                phase: "run.before",
                summary: "Experiment before failed: request req_before_123",
                affectedPlannedAttemptIds: expect.arrayContaining(
                  detail.plannedAttempts.map((member) => member.plannedAttemptId),
                ),
              }),
            ],
          });
          expect.soft(detail.diagnostics[0]?.affectedPlannedAttemptIds).toHaveLength(2);
          // Experiment setup still fails before dispatch. Keep the Run-level
          // human error guarantees here; cache degradation publishes Attempts.
          const shown = await niceeval.run(["show", `run:${run.runId}`]);
          expect(shown.exitCode, shown.diagnostic()).toBe(0);
          expect.soft(shown.stdout).toContain("Run error");
          expect.soft(shown.stdout).toContain("Experiment before");
          expect.soft(shown.stdout).toContain("Affected attempt count");
          expect.soft(shown.stdout).toContain("greet/hello");
          expect.soft(shown.stdout).not.toContain("experiment-setup-failed");
          expect.soft(shown.stdout).not.toContain("run.before");
          expect.soft(shown.stdout).toContain("req_before_123");
        }
        if (run.experimentId === "provider-error/sandbox" || run.experimentId === "provider-error/sandbox-secondary") {
          expect.soft(detail).toMatchObject({
            diagnostics: [
              expect.objectContaining({
                code: "sandbox-build-failed",
                affectedPlannedAttemptIds: [detail.plannedAttempts[0]!.plannedAttemptId],
              }),
            ],
          });
          const shown = await niceeval.run(["show", `run:${run.runId}`]);
          expect(shown.exitCode, shown.diagnostic()).toBe(0);
          expect(shown.stdout).toContain("Run error");
          expect(shown.stdout).toContain("Before dispatch");
          expect(shown.stdout).toContain("Affected attempt count");
          expect(shown.stdout).not.toContain("sandbox-build-failed");
          expect(shown.stdout).not.toContain("run.dispatch");
        }
        const output = run.experimentId === "short-error" ? shortOutput : compact;
        for (const member of detail.plannedAttempts) {
          if (member.publication.state === "published" && member.state === "executed") {
            expect(output).toContain(`details: niceeval show ${member.publication.attemptLocator}`);
          }
        }
      }
      const runsFor = (short: boolean) =>
        summaries
          .map(({ run }) => run.value)
          .filter((run) => (run.experimentId === "short-error") === short)
          .map((run) => run.runId)
          .sort();
      const shortRuns = runsFor(true);
      expect(shortRuns).toHaveLength(1);
      const shortNext = readReceiptAndNext(shortOutput, shortRuns);
      expect(shortNext).toBe(`show: niceeval show run:${shortRuns[0]} view: niceeval view run:${shortRuns[0]}`);

      const providerRuns = runsFor(false);
      expect(providerRuns).toHaveLength(6);
      const providerNext = readReceiptAndNext(compact, providerRuns);
      const nextCommands =
        /^show: niceeval show run:([0-9a-f-]+) view: niceeval view run:\1 \+5 more — niceeval run list --invocation (\S+)$/u;
      expect(providerNext).toMatch(nextCommands);
      const [, representativeRun, invocationId] = nextCommands.exec(providerNext)!;
      expect(providerRuns).toContain(representativeRun);
      const invocationRuns = await niceeval.run(["run", "list", "--invocation", invocationId!, "--json"]);
      expect(invocationRuns.exitCode, invocationRuns.diagnostic()).toBe(0);
      const invocation = invocationRuns.runListDocument();
      expect(invocation.omitted).toBe(0);
      expect(invocation.runs.map(({ runId }) => runId).sort()).toEqual(providerRuns);

      expect(shortOutput).not.toContain("details: niceeval view");
      expect(compact).not.toContain("details: niceeval view");
      const errorAttempts = summaries.flatMap(({ run }) =>
        run.plannedAttempts.flatMap(({ publication, state }) =>
          publication.state === "published" && state === "executed"
            ? [{ locator: publication.attemptLocator, experimentId: run.value.experimentId }]
            : [],
        ),
      );
      expect(errorAttempts).toHaveLength(7);
      const traceReasons = new Map([
        ["short-error", /Missing API_KEY; configure the provider before running/u],
        ["provider-error/e2b", /401 Unauthorized — E2B .*request req_e2b_feedback_123/u],
        ["provider-error/vercel", /403 Forbidden — Vercel .*request iad1::feedback-456/u],
        [
          "provider-error/prefix",
          /Instabox allocation failed: HTTP 400, prefix_allocation_failed, requestId=req_prefix_capacity_123/u,
        ],
      ]);
      for (const { locator, experimentId } of errorAttempts) {
        const reason = traceReasons.get(experimentId);
        if (reason === undefined) throw new Error(`Missing expected trace reason for ${experimentId}`);
        const queried = await niceeval.run(["show", locator, "execution", "--json"]);
        expect(queried.exitCode, queried.diagnostic()).toBe(0);
        const document = queried.attemptTrace();
        expect(document).toMatchObject({ operation: "attempt.trace", issues: [] });
        expect(document.trace.diagnostics.items, queried.diagnostic()).toEqual(
          expect.arrayContaining([expect.objectContaining({ summary: expect.stringMatching(reason) })]),
        );
      }

      const prefixJson = await niceeval.run(["exp", "provider-error/prefix", "--rerun", "all", "--json"], {
        // This fixture rejects allocations and does not implement recovery;
        // give the independent JSON observation its own provider ledger.
        env: { ...providerEnvironment, NICEEVAL_HOME: join(paths.projectRoot, "json-user") },
      });
      expect(prefixJson.exitCode, prefixJson.diagnostic()).toBe(1);
      expect(prefixJson.expTerminal().summary.beforeCaches).toEqual({
        total: 1,
        hit: 0,
        prepared: 0,
        degraded: 1,
        failed: 0,
      });
      expect(prefixJson.expEvalEvents()).toEqual([
        expect.objectContaining({
          evalId: "greet/hello",
          verdict: "errored",
          attempts: 3,
          passed: 0,
          locator: expect.any(String),
        }),
      ]);
      expect(prefixJson.expErrorEvents()).toEqual(
        Array.from({ length: 3 }, () =>
          expect.objectContaining({
            phase: "sandbox.create",
            reason: expect.stringContaining("prefix_allocation_failed"),
          }),
        ),
      );
      for (const error of prefixJson.expErrorEvents()) {
        expect.soft(error.reason, prefixJson.diagnostic()).toContain("req_prefix_capacity_123");
      }
      expect(prefixJson.expReceipt().createdRunIds).toHaveLength(1);

      const judge = await niceeval.run(["exp", "judge-precheck-error", "--rerun", "all", "--json"], {
        env: { ...providerEnvironment, CLI_JUDGE_TEST_KEY: "fixture-key" },
      });
      expect(judge.exitCode, judge.diagnostic()).toBe(1);
      const judgeRunId = judge.expReceipt().createdRunIds[0]!;
      expect(judgeRunId).toMatch(/^[0-9a-f-]{36}$/u);
    },
  );
});
