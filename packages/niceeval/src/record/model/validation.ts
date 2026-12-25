import * as Result from "effect/Result";
import { nonEmptyRecordIssues, recordIssue, type RecordIssue } from "../errors/record-errors.ts";

import { canonicalizeRunContext, validateRunContext } from "./run-context.ts";
import type { AttemptDocument, MembershipAction, RecordAttemptRef, RecordSlotIdentity, RunDocument } from "./core.ts";
import { compareCanonicalIdentity } from "./identifiers.ts";

function appendIssues(destination: RecordIssue[], prefix: readonly string[], nested: readonly RecordIssue[]): void {
  for (const issue of nested) {
    destination.push(recordIssue(issue.code, [...prefix, ...issue.path]));
  }
}

function isStrictlyAfter(previous: string | undefined, current: string): boolean {
  return previous === undefined || compareCanonicalIdentity(previous, current) < 0;
}

/** Rejects duplicate or non-canonically ordered immutable Slot identities. */
export function validateExpectedSlots(expectedSlots: readonly RecordSlotIdentity[]): readonly RecordIssue[] {
  const issues: RecordIssue[] = [];
  const seenSlotIds = new Set<string>();
  const seenEvalOrdinals = new Set<string>();
  let previous: string | undefined;

  for (const [index, slot] of expectedSlots.entries()) {
    const path = ["expectedSlots", String(index), "slotId"];
    if (!isStrictlyAfter(previous, slot.slotId)) {
      issues.push(
        recordIssue(
          previous === slot.slotId ? "record-expected-slot-duplicate" : "record-expected-slot-order-invalid",
          path,
        ),
      );
    }
    if (seenSlotIds.has(slot.slotId) && previous !== slot.slotId) {
      issues.push(recordIssue("record-expected-slot-duplicate", path));
    }
    const ordinalKey = `${slot.evalId}\u0000${String(slot.attemptOrdinal)}`;
    if (seenEvalOrdinals.has(ordinalKey)) {
      issues.push(recordIssue("record-expected-slot-duplicate", ["expectedSlots", String(index), "attemptOrdinal"]));
    }
    seenSlotIds.add(slot.slotId);
    seenEvalOrdinals.add(ordinalKey);
    previous = slot.slotId;
  }

  return issues;
}

/** Validates invariants entirely contained by the durable `run.json`. */
export function validateRunDocument(run: RunDocument): readonly RecordIssue[] {
  const issues: RecordIssue[] = [];
  if (run.completedAt < run.startedAt) {
    issues.push(recordIssue("record-run-time-order-invalid", ["completedAt"]));
  }
  const contextIssues = validateRunContext(run.context);
  appendIssues(issues, ["context"], contextIssues);
  const context = canonicalizeRunContext(run.context);
  if (Result.isSuccess(context) && context.success.experimentId !== run.experimentId) {
    issues.push(recordIssue("record-run-context-experiment-mismatch", ["context", "experimentId"]));
  }
  appendIssues(issues, [], validateExpectedSlots(run.expectedSlots));
  return issues;
}

/** Validates the action/reference coupling in one durable Member document. */
export function validateMemberDocument(member: {
  readonly action: MembershipAction;
  readonly attempt: RecordAttemptRef | null;
}): readonly RecordIssue[] {
  const requiresAttempt = member.action === "executed" || member.action === "carried" || member.action === "accepted";
  return requiresAttempt === (member.attempt !== null)
    ? []
    : [recordIssue("record-member-action-invalid", ["attempt"])];
}

/** Attempt-local shape is fully captured by its exact schema. */
export function validateAttemptDocument(_attempt: AttemptDocument): readonly RecordIssue[] {
  return [];
}

/** Converts validator output to the non-empty form carried by invalid read states. */
export { nonEmptyRecordIssues };
