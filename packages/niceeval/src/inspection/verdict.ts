import { assertionTitle } from "../assertions/record/title.ts";
import { foldRecordedAttemptVerdict, type VerdictState } from "../eval/record/verdict.ts";
import { recordedAttemptExecutionFailed } from "../eval/record/sealed-assertion.ts";
import type { AssertionFactValue, GateDisposition, ScoreContribution } from "../assertions/record/model.ts";
import type { InspectionAttemptResult } from "./results.ts";
import type { InspectionJson } from "./codec.ts";
import { archivedGradingOf, archivedScore } from "./archived.ts";
import { readInspectionAssertions, type ResolvedInspectionAttempt } from "./facts.ts";

export function attemptVerdict(
  resolved: ResolvedInspectionAttempt,
  assertions = readInspectionAssertions(resolved),
  evaluationKind?: "pass" | "score",
): VerdictState | undefined {
  const archived = archivedGradingOf(resolved);
  if (archived !== undefined) return archived.verdict;
  if (assertions.state === "available") {
    return foldRecordedAttemptVerdict({
      outcome: resolved.attempt.outcome,
      skip: resolved.grading.document.skip,
      assertions: assertions.value,
      ...(evaluationKind === undefined ? {} : { evaluationKind }),
    });
  }
  if (assertions.state !== "failed" || assertions.attachment === undefined) {
    return undefined;
  }
  if (recordedAttemptExecutionFailed(resolved.attempt)) return "errored";
  if (containsRequiredAssertionError(assertions.attachment.value)) return "errored";
  if (evaluationKind === "score") return undefined;
  return containsFailedDecision(assertions.attachment.value) ? "failed" : undefined;
}

function containsFailedDecision(value: InspectionJson): boolean {
  const entries = assertionWireEntries(value);
  return (
    entries?.some((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
      const decision = (entry as Readonly<Record<string, InspectionJson>>).decision;
      if (typeof decision !== "object" || decision === null || Array.isArray(decision)) return false;
      const record = decision as Readonly<Record<string, InspectionJson>>;
      return record.result === "mismatched" && record.gate === "failed";
    }) ?? false
  );
}

function containsRequiredAssertionError(value: InspectionJson): boolean {
  const entries = assertionWireEntries(value);
  return (
    entries?.some((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
      const record = entry as Readonly<Record<string, InspectionJson>>;
      const decision = record.decision;
      const policy = record.policy;
      const requirement =
        typeof policy === "object" && policy !== null && !Array.isArray(policy)
          ? (policy as Readonly<Record<string, InspectionJson>>).requirement
          : undefined;
      if (
        typeof decision !== "object" ||
        decision === null ||
        Array.isArray(decision) ||
        typeof requirement !== "object" ||
        requirement === null ||
        Array.isArray(requirement)
      )
        return false;
      const decisionRecord = decision as Readonly<Record<string, InspectionJson>>;
      const requirementRecord = requirement as Readonly<Record<string, InspectionJson>>;
      return (
        (decisionRecord.result === "unavailable" || decisionRecord.result === "errored") &&
        decisionRecord.gate === "unavailable" &&
        requirementRecord.state === "available" &&
        requirementRecord.value === "required"
      );
    }) ?? false
  );
}

function assertionWireEntries(value: InspectionJson): readonly InspectionJson[] | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = (value as Readonly<Record<string, InspectionJson>>)["entries-data"];
  return Array.isArray(entries) ? entries : undefined;
}

/** Bounded preview; counts are folded over every recorded required failure. */
export function attemptVerdictCauses(
  verdict: VerdictState | undefined,
  assertions: ReturnType<typeof readInspectionAssertions>,
): InspectionAttemptResult["verdictCauses"] {
  if (verdict !== "errored" || assertions.state !== "available") return undefined;
  type Causes = NonNullable<InspectionAttemptResult["verdictCauses"]>;
  const items: Causes["items"][number][] = [];
  const groups = new Map<string, Causes["groups"][number]>();
  const limit = 20;
  let total = 0;
  for (const entry of assertions.value.entries) {
    if (
      entry.policy.requirement.state !== "available" ||
      entry.policy.requirement.value !== "required" ||
      (entry.decision.result !== "unavailable" && entry.decision.result !== "errored")
    )
      continue;
    const detail = entry.explanationRetention.state === "retained" ? entry.explanationRetention.value : undefined;
    const failureDetail = detail === undefined ? null : (retainedFailureCode(detail) ?? null);
    const cause = {
      result: entry.decision.result,
      reason: entry.decision.reason as Causes["items"][number]["reason"],
      failureDetail,
    };
    total++;
    if (items.length < limit) items.push({ entryId: entry.entryId, label: assertionTitle(entry), ...cause });
    const key = JSON.stringify(cause);
    const previous = groups.get(key);
    groups.set(key, { ...cause, count: (previous?.count ?? 0) + 1 });
  }
  if (total === 0) return undefined;
  return {
    items,
    groups: [...groups.values()].slice(0, limit),
    total,
    hasMore: total > items.length,
    omittedCount: total - items.length,
    omittedGroupCount: Math.max(0, groups.size - limit),
  };
}

const FAILED_GATE_LIMIT = 20;
const FAILED_GATE_TEXT_LIMIT = 400;

/** Gates that failed a Pass Eval or zeroed a Score Eval. An errored Attempt has other causes. */
export function attemptFailedGates(
  verdict: VerdictState | undefined,
  assertions: ReturnType<typeof readInspectionAssertions>,
): InspectionAttemptResult["failedGates"] {
  if ((verdict !== "failed" && verdict !== "scored") || assertions.state !== "available") return undefined;
  const failed = assertions.value.entries.filter((entry) => entry.decision.gate === "failed");
  if (failed.length === 0) return undefined;
  const items = failed.slice(0, FAILED_GATE_LIMIT).map((entry) => {
    const retained = entry.explanationRetention.state === "retained" ? entry.explanationRetention.value : undefined;
    const observed = entry.evaluation.observed;
    const condition = entry.policy.condition.state === "available" ? entry.policy.condition.value : undefined;
    const threshold = condition?.kind === "at-least" ? condition.threshold : undefined;
    const texts = {
      expected:
        factText(retained, "expected") ??
        (threshold === undefined ? declaredMatcher(entry.criterion) : `at least ${threshold}`),
      actual: factText(retained, "received") ?? (threshold === undefined ? undefined : factText(observed, "value")),
      detail: factText(observed, "rationale") ?? factText(retained, "rationale") ?? factText(retained, "message"),
    };
    const preview = (text: string | undefined) =>
      text === undefined ? null : [...text].slice(0, FAILED_GATE_TEXT_LIMIT).join("");
    return {
      entryId: entry.entryId,
      label: assertionTitle(entry),
      groupPath: entry.display.groupPath,
      expected: preview(texts.expected),
      actual: preview(texts.actual),
      detail: preview(texts.detail),
      truncated: Object.values(texts).some((text) => text !== undefined && [...text].length > FAILED_GATE_TEXT_LIMIT),
    };
  });
  return { items, total: failed.length, omittedCount: failed.length - items.length };
}

/** Names the matcher when it did not retain an expected operand. */
function declaredMatcher(criterion: { readonly state: string; readonly value?: unknown }): string | undefined {
  const read = (value: unknown, key: string): unknown =>
    typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
  if (criterion.state !== "available" || read(criterion.value, "id") !== "value-match") return undefined;
  const name = read(read(read(criterion.value, "data"), "matcher"), "name");
  return typeof name === "string" ? name : undefined;
}

/** Reads one named fact, including the `{ state, value }` form used by measured facts. */
function factText(fact: AssertionFactValue | undefined, label: string): string | undefined {
  if (fact?.kind !== "fields") return undefined;
  const value = fact.fields.find((field) => field.label === label)?.value;
  if (value?.kind === "text") return value.text;
  if (value?.kind === "value") return value.value === null ? undefined : String(value.value);
  return factText(value, "value");
}

function retainedFailureCode(value: AssertionFactValue): string | undefined {
  if (value.kind !== "fields") return undefined;
  // These are retained evaluator detail fields, never inferred from human messages.
  for (const name of ["failureDetail", "code"]) {
    const field = value.fields.find((field) => field.label === name)?.value;
    if (field?.kind === "value" && typeof field.value === "string") return field.value;
  }
  for (const field of value.fields) {
    if (field.label !== "detail") continue;
    const code = retainedFailureCode(field.value);
    if (code !== undefined) return code;
  }
  return undefined;
}

/** The Verdict and score that one grading decided. */
export function summarizeAttempt(
  resolved: ResolvedInspectionAttempt,
  assertions = readInspectionAssertions(resolved),
): Pick<InspectionAttemptResult, "verdict" | "score"> {
  const archived = archivedGradingOf(resolved);
  return {
    verdict: attemptVerdict(resolved, assertions) ?? null,
    score:
      archived === undefined
        ? assertionScore(
            assertions.state === "available" ? assertions.value.entries : [],
            assertions.state === "available" ? assertions.value.evaluationKind : undefined,
          )
        : archivedScore(archived),
  };
}

export function assertionScore(
  entries: readonly {
    readonly contribution: ScoreContribution;
    readonly decision: { readonly gate: GateDisposition };
  }[],
  evaluationKind?: "pass" | "score",
): InspectionAttemptResult["score"] {
  let possible = 0;
  let rawEarned = 0;
  let scored = 0;
  let unavailable = 0;
  let hasGateFailure = false;
  for (const { contribution, decision } of entries) {
    if (decision.gate === "failed") hasGateFailure = true;
    if (contribution.state === "earned") {
      possible += contribution.points;
      rawEarned += contribution.earned;
      scored += 1;
    } else if (contribution.state === "unavailable") {
      possible += contribution.points;
      unavailable += 1;
    }
  }
  if (scored === 0 && unavailable === 0) {
    if (evaluationKind === "score") {
      return { state: "complete" as const, earned: 0, rawEarned: 0, zeroedByGate: hasGateFailure, possible: 0 };
    }
    return { state: "not-scored" as const };
  }
  if (unavailable > 0) return { state: "unavailable" as const, earned: rawEarned, possible, unavailable };
  const zeroedByGate = hasGateFailure;
  return { state: "complete" as const, earned: zeroedByGate ? 0 : rawEarned, rawEarned, zeroedByGate, possible };
}
