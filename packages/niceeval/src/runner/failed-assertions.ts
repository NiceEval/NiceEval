// The Assertions that made an Attempt fail or error, for JUnit and terminal feedback.
//
// A fresh Attempt is encoded the way the Record stores it before it is projected, so the run that
// produced a failure and a later run that reuses it give the same reason.

import { Effect } from "effect";
import type { SealedAttemptAssertions } from "../assertions/api.ts";
import { encodeSealedAssertionEntry } from "../assertions/record/attachment.ts";
import type {
  AssertionCriterionRecord,
  AssertionCriterionRecordOuter,
  AssertionEntryOuter,
  AssertionFactValue,
  BoundedJsonObject,
  BuiltInCriterion,
  WritableCriterionEnvelope,
} from "../assertions/record/model.ts";
import type { FailedAssertion } from "../assertions/types.ts";
import { NiceEvalRecordAttachments } from "../record/family/catalog.ts";
import { recordHost } from "../record/host/runtime.ts";
import type { ReadableAttempt, RecordReadSession, SelectedAttemptRef } from "../record/host/types.ts";
import type { RecordRoot } from "../record/platform/root.ts";
import type { SourceLoc, Verdict } from "../shared/types.ts";
import { attemptTerminalOf } from "../shared/verdict.ts";
import type { RunnerAttemptSourceCaptureSnapshot } from "./source-producer.ts";
import type { EvalResult } from "./types.ts";

type FailedTerminal = Extract<Verdict, "failed" | "errored">;
type Criterion = WritableCriterionEnvelope | BoundedJsonObject;
type ProjectedEntry = Pick<
  AssertionEntryOuter<unknown>,
  "display" | "evaluation" | "decision" | "policy" | "explanationRetention"
> & { readonly criterion: AssertionCriterionRecord | AssertionCriterionRecordOuter };

const locationsByResult = new WeakMap<EvalResult, readonly (SourceLoc | undefined)[]>();

/** Keeps where each Assertion was declared; the sealed value itself has no source field. */
export function retainAssertionLocations(result: EvalResult, capture: RunnerAttemptSourceCaptureSnapshot): void {
  locationsByResult.set(
    result,
    capture.entries.map(
      (entry) => entry.occurrences.find((occurrence) => occurrence.role === "declaration")?.site?.location,
    ),
  );
}

function decided(entry: Pick<ProjectedEntry, "decision">, terminal: FailedTerminal): boolean {
  return terminal === "failed"
    ? entry.decision.gate === "failed"
    : entry.decision.result === "errored" || entry.decision.gate === "unavailable";
}

/** Projects a completed Attempt; other verdicts have no failing Assertion. */
export function failedAssertionsOf(
  result: EvalResult,
  sealed: SealedAttemptAssertions | undefined,
): readonly FailedAssertion[] {
  const terminal = attemptTerminalOf(result);
  if (sealed === undefined || (terminal !== "failed" && terminal !== "errored")) return [];
  const reason = result.events?.findLast((event) => event.type === "error")?.message;
  const captured = locationsByResult.get(result);
  // Locations join by position, which only holds while every entry was captured.
  const locations = captured?.length === sealed.entries.length ? captured : undefined;
  return sealed.entries.flatMap((entry, index) => {
    const { result: decision } = entry;
    if (!decided({ decision: { result: decision.state, reason: null, gate: decision.gate } }, terminal)) return [];
    const subject = entry.subject.kind === "snapshot" ? entry.subject.value : undefined;
    return [
      failedAssertion(encodeSealedAssertionEntry(entry), {
        status: statusOf(subject),
        reason,
        location: locations?.[index],
      }),
    ];
  });
}

/** Reads why each reused Attempt failed, keyed by its Attempt id. */
export function readReusedFailedAssertions(
  root: RecordRoot,
  attempts: readonly Pick<SelectedAttemptRef, "originRunId" | "attemptId">[],
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* recordHost.openRead({ root });
      const wanted = new Set<string>(attempts.map((attempt) => attempt.attemptId));
      const selection = yield* reader.selectRuns({
        runIds: [...new Set(attempts.map((attempt) => attempt.originRunId))],
        includePublishedActive: true,
      });
      const failures = new Map<string, readonly FailedAssertion[]>();
      for (const runRef of selection.runRefs) {
        const run = yield* reader.readRun(runRef);
        if (run.state !== "available") continue;
        for (const { attempt: ref } of run.value.members) {
          if (ref === undefined || !wanted.has(ref.attemptId) || failures.has(ref.attemptId)) continue;
          const attempt = yield* reader.readAttempt(ref);
          if (attempt.state === "available") failures.set(ref.attemptId, yield* readFailed(reader, attempt.value));
        }
      }
      return failures;
    }),
  );
}

function readFailed(reader: RecordReadSession, attempt: ReadableAttempt) {
  return Effect.gen(function* () {
    const assertions = yield* reader.read(attempt.owner, NiceEvalRecordAttachments.assertions);
    if (assertions.state !== "available") return [];
    const failed = assertions.value.entries.filter((entry) => decided(entry, "failed"));
    if (failed.length === 0) return [];
    const turns = yield* reader.read(attempt.owner, NiceEvalRecordAttachments.agentTurns);
    const reason =
      turns.state === "available"
        ? turns.value.segments
            .flatMap((segment) => segment.items)
            .flatMap((item) => (item.kind === "conversation-error" ? [item.summary] : []))
            .at(-1)
        : undefined;
    return yield* Effect.forEach(failed, (entry) =>
      Effect.gen(function* () {
        const source = entry.materials.source;
        const readsStatus =
          entry.criterion.state === "available" &&
          entry.criterion.value.id === "scope-status" &&
          source.kind === "content";
        const status = readsStatus
          ? statusOf(JSON.parse(new TextDecoder().decode(yield* assertions.content.bytes(source.content))))
          : undefined;
        return failedAssertion(entry, { status, reason, location: undefined });
      }),
    );
  });
}

function statusOf(subject: unknown): string | undefined {
  if (typeof subject !== "object" || subject === null || !("status" in subject)) return undefined;
  return typeof subject.status === "string" ? subject.status : undefined;
}

function failedAssertion(
  entry: ProjectedEntry,
  context: {
    readonly status: string | undefined;
    readonly reason: string | undefined;
    readonly location: SourceLoc | undefined;
  },
): FailedAssertion {
  const criterion = entry.criterion.state === "available" ? entry.criterion.value : undefined;
  return {
    title: entry.display.label ?? (criterion === undefined ? "Assertion" : criterionTitle(criterion)),
    ...comparison(entry, criterion, context.status),
    reason: context.reason,
    location: context.location,
  };
}

function builtIn(criterion: Criterion | undefined): BuiltInCriterion | undefined {
  // The Record codec has already checked the data of every built-in criterion.
  return criterion !== undefined && "kind" in criterion && criterion.kind === "builtin"
    ? (criterion as unknown as BuiltInCriterion)
    : undefined;
}

function comparison(
  entry: ProjectedEntry,
  criterion: Criterion | undefined,
  status: string | undefined,
): Pick<FailedAssertion, "matcher" | "expected" | "received"> {
  const known = builtIn(criterion);
  if (known?.id === "scope-status") {
    return {
      matcher: undefined,
      expected: known.data.assertion === "succeeded" ? "completed" : undefined,
      received: status,
    };
  }
  if (known?.id === "occurrence" && known.data.quantifier !== undefined) {
    const quantifier = known.data.quantifier;
    const receipt =
      entry.evaluation.kind === "matcher-current" && entry.evaluation.artifact.kind === "collection-filter"
        ? entry.evaluation.artifact.receipt
        : undefined;
    return {
      matcher: known.data.matcher,
      expected: quantifier.kind === "absent" ? "none" : `${quantifier.kind.replaceAll("-", " ")} ${quantifier.count}`,
      received: receipt === undefined ? undefined : `${receipt.matched}`,
    };
  }
  const condition = entry.policy.condition;
  if (condition.state === "available" && condition.value.kind === "at-least") {
    const measured = field(entry.evaluation.observed, "value");
    return { matcher: undefined, expected: `at least ${condition.value.threshold}`, received: measured };
  }
  const explanation = entry.explanationRetention.state === "retained" ? entry.explanationRetention.value : undefined;
  return {
    matcher: field(explanation, "message"),
    expected: field(explanation, "expected"),
    received: field(explanation, "received"),
  };
}

function field(value: AssertionFactValue | undefined, label: string): string | undefined {
  if (value?.kind !== "fields") return undefined;
  const found = value.fields.find((candidate) => candidate.label === label)?.value;
  if (found?.kind === "text") return found.text;
  return found?.kind === "value" && found.value !== null ? String(found.value) : undefined;
}

function criterionTitle(criterion: Criterion): string {
  const known = builtIn(criterion);
  if (known === undefined)
    return "name" in criterion && typeof criterion.name === "string" ? criterion.name : "Assertion";
  switch (known.id) {
    case "scope-status":
      return known.data.assertion === "succeeded"
        ? `${known.data.scope} succeeded`
        : `${known.data.scope} had no failed actions`;
    case "value-match":
    case "numeric-comparison":
      return "value matched";
    case "occurrence":
      return `${known.data.scope} ${known.data.occurrence} ${known.data.assertion}`;
    case "judge-measurement":
    case "llm-measurement":
    case "agent-judge-measurement":
      return known.data.name;
    case "sandbox-change-scope":
      return "changes stayed within allowed paths";
    case "sandbox-unchanged-within":
      return "protected paths stayed unchanged";
    case "sandbox-diff-paths":
      return known.data.operation === "in-diff"
        ? "pattern appeared in changed paths"
        : "pattern absent from changed paths";
    case "sandbox-in-diff":
      return "pattern appeared in agent changes";
    case "sandbox-workspace-access":
      return known.data.polarity === "accessed"
        ? `accessed workspace (${known.data.summary})`
        : `did not access workspace (${known.data.summary})`;
    case "sandbox-result":
      return known.data.operation.replaceAll("-", " ");
    case "direct-score":
      return "direct score";
  }
}
