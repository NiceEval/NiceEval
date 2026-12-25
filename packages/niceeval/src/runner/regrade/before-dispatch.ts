// @concord-file
// @concord-implements docs/feature/replayable-grading/architecture.md#调度
// Grades earlier executions again before the first Agent of an Invocation starts.
import { Effect } from "effect";
import { encodeAttemptLocator } from "../../attempt-locator.ts";
import { JudgePromptCache } from "../../judge/prompt-cache.ts";
import { JudgeUsageCollector } from "../../o11y/judge-usage.ts";
import type { JudgeUsageAttachment } from "../../record/family/judge-usage/schema.ts";
import { recordHost } from "../../record/host/runtime.ts";
import type { RecordRoot } from "../../record/platform/root.ts";
import { reportDiagnostic } from "../feedback/sink.ts";
import type { RunnerRecordCoordinator } from "../record.ts";
import { cacheKey } from "../fingerprint.ts";
import type { ExecutionReusePlanSlot } from "../reuse-plan.ts";
import type { AgentRun, DiscoveredEval } from "../types.ts";
import {
  isRegradable,
  previewRegrade,
  regrade,
  type RegradePosition,
  type RegradePreview,
  type RegradeSettings,
} from "./position.ts";

/** Pairs every gap that another grading can fill with its current definition. */
export function regradePositionsOf(input: {
  readonly slots: readonly ExecutionReusePlanSlot[];
  readonly runs: readonly AgentRun[];
  readonly evals: readonly DiscoveredEval[];
  readonly judges: ReadonlyMap<string, RegradePosition["judge"]>;
  readonly manifests: ReadonlyMap<string, RegradePosition["manifest"]>;
}): readonly RegradePosition[] {
  const runs = new Map(input.runs.map((run) => [run.experimentId, run]));
  const evals = new Map(input.evals.map((evalDef) => [evalDef.id, evalDef]));
  return input.slots.filter(isRegradable).map((slot) => {
    const run = runs.get(slot.experimentId);
    const evalDef = evals.get(slot.evalId);
    const manifest = run === undefined ? undefined : input.manifests.get(cacheKey(run, slot.evalId));
    if (run === undefined || evalDef === undefined || manifest === undefined)
      throw new Error(`Missing current definition of ${JSON.stringify([slot.experimentId, slot.evalId])}.`);
    return { slot, evalDef, run, judge: input.judges.get(cacheKey(run, slot.evalId)), manifest };
  });
}

/** What each position would do. Asks no Judge and writes nothing. */
export const previewRegrades = Effect.fn("regrade.preview")(function* (input: {
  readonly recordRoot: RecordRoot;
  readonly positions: readonly RegradePosition[];
  readonly settings: RegradeSettings;
  readonly concurrency: number;
}) {
  if (input.positions.length === 0) return new Map<ExecutionReusePlanSlot, RegradePreview>();
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* recordHost.openRead({ root: input.recordRoot });
      const previews = yield* Effect.forEach(
        input.positions,
        (position) =>
          Effect.map(previewRegrade(reader, position, input.settings), (preview) => [position.slot, preview] as const),
        { concurrency: input.concurrency },
      );
      return new Map<ExecutionReusePlanSlot, RegradePreview>(previews);
    }),
  );
});

export const regradeBeforeDispatch = Effect.fn("regrade.beforeDispatch")(function* (input: {
  readonly recordRoot: RecordRoot;
  readonly coordinator: Pick<RunnerRecordCoordinator, "publishRegrade">;
  readonly positions: readonly RegradePosition[];
  readonly settings: RegradeSettings;
  readonly concurrency: number;
  readonly budgetExhausted: (run: AgentRun) => boolean;
  /** Receives the known cost in USD; `complete` is false when some call has no known cost. */
  readonly charge: (run: AgentRun, cost: { readonly usd: number; readonly complete: boolean }) => void;
}) {
  const { positions, settings, coordinator } = input;
  if (positions.length === 0) return;
  const unsaved = new Map<string, UnsavedCost>();
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => reportUnsavedCosts(unsaved)));
      const reader = yield* recordHost.openRead({ root: input.recordRoot });
      yield* Effect.forEach(
        positions,
        (position) =>
          Effect.gen(function* () {
            const { run, slot, judge, evalDef } = position;
            if (settings.signal.aborted || input.budgetExhausted(run)) return;
            const locator = encodeAttemptLocator(slot.candidate.attemptId);
            const warn = (code: string, message: string) =>
              reportDiagnostic({
                key: `${code}:${locator}`,
                code,
                severity: "warning",
                message: `${locator}: ${message}`,
                identity: { experimentId: run.experimentId, evalId: evalDef.id, attempt: slot.attempt },
                data: undefined,
              });
            const calls = new JudgeUsageCollector(settings.pricing, settings.signal, () =>
              warn(
                "judge-transport-cleanup-incomplete",
                "Judge transport cleanup did not settle before its local deadline; remote completion is unknown.",
              ),
            );
            const judgePromptCache =
              judge?.protocol.kind !== "chat-completions"
                ? undefined
                : new JudgePromptCache(judge, slot.candidate.attemptId, () =>
                    warn(
                      "judge-prompt-cache-key-rejected",
                      "Judge Provider rejected prompt_cache_key. Remaining requests of this grading will omit it.",
                    ),
                  );
            let saved = false;
            // Without a published grading, no row of the Run owns this usage.
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                const usage = calls.snapshot();
                if (saved || usage.calls.length === 0) return;
                const { usd, everyCallPriced } = costOf(usage);
                const earlier = unsaved.get(run.experimentId);
                unsaved.set(run.experimentId, {
                  gradings: (earlier?.gradings ?? 0) + 1,
                  usd: (earlier?.usd ?? 0) + usd,
                  everyCallPriced: everyCallPriced && earlier?.everyCallPriced !== false,
                });
              }),
            );
            const outcome = yield* regrade(reader, position, settings, { judgeUsage: calls, judgePromptCache }).pipe(
              Effect.ensuring(Effect.promise(() => calls.closeAndDrain())),
            );
            const usage = calls.snapshot();
            if (usage.calls.length > 0) input.charge(run, costOf(usage));
            // Calls that the user cancelled look like a Judge without an answer.
            if (outcome.state === "blocked" || settings.signal.aborted) return;
            yield* coordinator.publishRegrade({ run, evalDef, attempt: slot.attempt }, outcome.draft, usage);
            saved = true;
          }).pipe(Effect.scoped),
        { concurrency: input.concurrency, discard: true },
      );
    }),
  );
});

interface JudgeCost {
  readonly usd: number;
  /** False when some answered call has no known cost. */
  readonly complete: boolean;
  /** False when some call, answered or not, has no known cost. */
  readonly everyCallPriced: boolean;
}

interface UnsavedCost {
  readonly gradings: number;
  readonly usd: number;
  readonly everyCallPriced: boolean;
}

/** One total per Experiment, because the terminal folds diagnostics of the same kind. */
function reportUnsavedCosts(costs: ReadonlyMap<string, UnsavedCost>): void {
  for (const [experimentId, { gradings, usd, everyCallPriced }] of costs) {
    const known = `$${usd.toFixed(4)}`;
    const unpriced = usd === 0 ? "an unknown amount" : `at least ${known}`;
    reportDiagnostic({
      key: `regrade-judge-cost-unsaved:${experimentId}`,
      code: "regrade-judge-cost-unsaved",
      severity: "warning",
      message: `${experimentId}: Judge calls of ${gradings} ${gradings === 1 ? "grading that was" : "gradings that were"} not published cost ${everyCallPriced ? known : unpriced}. The Run does not store this cost.`,
      identity: undefined,
      data: { experimentId, gradings, knownUsd: usd, complete: everyCallPriced },
    });
  }
}

function costOf({ calls, priceReceipts }: JudgeUsageAttachment): JudgeCost {
  const estimates = new Map(priceReceipts.map((receipt) => [receipt.callId, receipt]));
  let usd = 0;
  let complete = true;
  let everyCallPriced = true;
  for (const { callId, cost, status } of calls) {
    const estimate = estimates.get(callId);
    if (estimate !== undefined) {
      usd += Number(estimate.amount);
      complete &&= estimate.state === "complete";
      everyCallPriced &&= estimate.state === "complete";
    } else if (cost?.currency === "USD") usd += Number(cost.amount);
    else {
      everyCallPriced = false;
      if (status === "succeeded") complete = false;
    }
  }
  return { usd, complete, everyCallPriced };
}
