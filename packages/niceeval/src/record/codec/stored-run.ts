import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { encodeAttemptLocator } from "../../attempt-locator.ts";
import type { RunAbsenceReason } from "../../run/protocol.ts";
import type { AttemptDocument, GradingDocument, MemberDocument, RunDocument } from "../model/core.ts";
import { GradingDocumentSchema } from "../model/definition.ts";
import type { PersistedMember, SealedRunCore } from "../sqlite/types.ts";
import { decodeAttemptDocument, decodeMemberDocument, decodeRunDocument, RecordExactParseOptions } from "./core.ts";

export interface StoredRunDocuments {
  readonly run: RunDocument;
  readonly members: readonly MemberDocument[];
  /** Attempts this Run executed. */
  readonly attempts: readonly AttemptDocument[];
  /** Gradings this Run published, including those of Attempts from other Runs. */
  readonly gradings: readonly GradingDocument[];
}

export interface StoredRunInvalid {
  readonly reason: string;
  readonly cause: unknown;
}

const decodeGradingDocument = Schema.decodeUnknownResult(GradingDocumentSchema, RecordExactParseOptions);

export function absenceMemberAction(reason: RunAbsenceReason): "not-dispatched" | "interrupted" {
  return reason === "interrupted-before-publication" || reason === "dispatch-failed" ? "interrupted" : "not-dispatched";
}

function memberInput(member: PersistedMember): unknown {
  return "absenceReason" in member
    ? {
        slotId: member.slotId,
        action: absenceMemberAction(member.absenceReason),
        attempt: null,
        absenceReason: member.absenceReason,
      }
    : {
        slotId: member.slotId,
        action: member.action,
        attempt: { originRunId: member.attempt.originRunId, attemptId: member.attempt.attemptId },
        grading: member.grading,
      };
}

/** Assembles the typed documents of one Run from its stored rows and checks how they relate. */
export function decodeStoredRun(core: SealedRunCore): Result.Result<StoredRunDocuments, StoredRunInvalid> {
  const invalid = (reason: string, cause?: unknown) => Result.fail({ reason, cause });
  let context: unknown;
  try {
    context = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(core.contextBytes)) as unknown;
  } catch (cause) {
    return invalid("Run context is not UTF-8 JSON", cause);
  }
  const run = decodeRunDocument({
    runId: core.runId,
    experimentId: core.experimentId,
    context,
    startedAt: Date.parse(core.startedAt),
    ...(core.completedAt === undefined ? {} : { completedAt: Date.parse(core.completedAt) }),
    expectedSlots: core.slots.map(({ slotId, evalId, attemptOrdinal, executionIdentityDigest }) => ({
      slotId,
      evalId,
      attemptOrdinal,
      executionIdentityDigest,
    })),
  });
  if (Result.isFailure(run)) return invalid("Run rows are invalid", run.failure);
  const slots = new Map<string, (typeof core.slots)[number]>(core.slots.map((slot) => [slot.slotId, slot]));

  const attempts: AttemptDocument[] = [];
  for (const stored of core.attempts) {
    const slot = slots.get(stored.slotId);
    if (slot === undefined) return invalid(`Attempt ${stored.attemptId} has no planned position`);
    const attempt = decodeAttemptDocument({
      attemptId: stored.attemptId,
      originRunId: core.runId,
      slotId: stored.slotId,
      evalId: slot.evalId,
      executionIdentityDigest: slot.executionIdentityDigest,
      outcome: stored.outcome,
    });
    if (Result.isFailure(attempt)) return invalid(`Attempt ${stored.attemptId} is invalid`, attempt.failure);
    if (encodeAttemptLocator(attempt.success.attemptId) !== stored.attemptLocator)
      return invalid(`Attempt ${stored.attemptId} has a different locator`);
    attempts.push(attempt.success);
  }

  const gradings: GradingDocument[] = [];
  for (const { attemptId, gradingId, gradingIdentityDigest, cause, baseGradingId, skip } of core.gradings) {
    const grading = decodeGradingDocument({
      attemptId,
      gradingId,
      runId: core.runId,
      gradingIdentityDigest,
      cause,
      baseGradingId,
      skip,
    });
    if (Result.isFailure(grading)) return invalid(`Grading ${gradingId} is invalid`, grading.failure);
    gradings.push(grading.success);
  }

  const attemptIds = new Set<string>(attempts.map(({ attemptId }) => attemptId));
  const members: MemberDocument[] = [];
  const occupied = new Set<string>();
  for (const stored of core.members) {
    if (!slots.has(stored.slotId) || occupied.has(stored.slotId))
      return invalid(`Planned position ${stored.slotId} is unknown or has two results`);
    occupied.add(stored.slotId);
    const member = decodeMemberDocument(memberInput(stored));
    if (Result.isFailure(member)) return invalid(`Result of ${stored.slotId} is invalid`, member.failure);
    if (
      member.success.action === "executed" &&
      (member.success.attempt.originRunId !== core.runId || !attemptIds.has(member.success.attempt.attemptId))
    )
      return invalid(`Executed result of ${stored.slotId} does not name an Attempt of this Run`);
    members.push(member.success);
  }
  if (core.completedAt !== undefined && occupied.size !== slots.size)
    return invalid("A closed Run has planned positions without a result or a reason");
  return Result.succeed({ run: run.success, members, attempts, gradings });
}
