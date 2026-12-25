// @concord-file
// @concord-implements docs/feature/inspection/README.md
// @concord-implements docs/feature/inspection/architecture.md
// @concord-implements docs/feature/inspection/use-case/inspection-check-completeness.md
import { Result } from "effect";
import * as Data from "effect/Data";
import { attachmentValueContents, readAttachmentPayload } from "../record/sqlite/attachment-payload.ts";

import { encodeAttemptLocator, encodeGradedLocator, parseGradedLocator } from "../attempt-locator.ts";
import { mintRecordContentHandle, type RecordContentHandle } from "../record/attachment/content.ts";
import {
  hydrateRecordAttachmentCurrentWithClosure,
  mintRecordAttachmentReference,
  RecordAttachmentReference,
  recordAttachmentReferenceWire,
} from "../record/attachment/protocol.ts";
import { decodeMemberDocument } from "../record/codec/core.ts";
import { absenceMemberAction, decodeStoredRun } from "../record/codec/stored-run.ts";
import { NiceEvalCurrentRecordAttachments, NiceEvalRecordAttachments } from "../record/family/current.ts";
import type { AssertionsAttachment } from "../record/family/assertions/definition.ts";
import type { AttemptDocument, GradingDocument, MemberDocument, RunDocument } from "../record/model/core.ts";
import type {
  PersistedContentMetadata,
  SealedAttachmentMetadata,
  SealedRunCore,
  SealedRunSummary,
} from "../record/sqlite/types.ts";
import { closeInspectionJson, isInspectionCodecError, type InspectionJson } from "./codec.ts";
import type { InspectionFactSource } from "./source.ts";
import { InspectionSha256 } from "./bytes.ts";
import type { ReadableRunResource } from "../run/storage/types.ts";

export class InspectionUnsupportedFormatError extends Data.TaggedError("InspectionUnsupportedFormatError")<{}> {
  readonly code = "unsupported-format";
  constructor(message: string) {
    super();
    this.name = "Error";
    this.message = message;
  }
}

export interface DecodedInspectionAttachment {
  readonly physical: SealedAttachmentMetadata;
  readonly rawValue: unknown;
  readonly value: InspectionJson;
}

/** A strictly decoded sealed Run with its browser-neutral reader capability. */
export interface LoadedInspectionRun {
  readonly source: InspectionFactSource;
  readonly physical: SealedRunCore;
  readonly run: RunDocument;
  readonly members: readonly MemberDocument[];
  readonly attempts: readonly AttemptDocument[];
  /** Gradings this Run published, including those of Attempts from other Runs. */
  readonly gradings: readonly GradingDocument[];
  readonly attachments: readonly DecodedInspectionAttachment[];
}

/** Exact lifecycle resource plus its optional published Core at one cutoff. */
export interface LoadedInspectionRunResource {
  readonly source: InspectionFactSource;
  readonly resource: ReadableRunResource;
  readonly members: readonly MemberDocument[];
  readonly supporting: readonly LoadedInspectionRun[];
  readonly published: LoadedInspectionRun | undefined;
}

export interface InspectionAttemptTarget {
  readonly run: LoadedInspectionRun;
  readonly member: MemberDocument;
}

/** One published judgement and the Run that published it. */
export interface InspectionGrading {
  readonly document: GradingDocument;
  readonly run: LoadedInspectionRun;
}

/** An origin Attempt with one of its gradings, plus every target membership visible to the resolver. */
export interface ResolvedInspectionAttempt {
  readonly attempt: AttemptDocument;
  readonly origin: LoadedInspectionRun;
  readonly grading: InspectionGrading;
  readonly locator: string;
  readonly targets: readonly InspectionAttemptTarget[];
}

export type InspectionAssertionsRead =
  | {
      readonly state: "available";
      readonly attachment: DecodedInspectionAttachment;
      readonly value: AssertionsAttachment;
      readonly contents: WeakMap<object, PersistedContentMetadata>;
      readonly issues: readonly InspectionJson[];
    }
  | {
      /** `not-archived`: the Run came from its archive, which keeps the conclusion but not these facts. */
      readonly state: "not-recorded" | "not-archived" | "unsupported" | "failed";
      readonly attachment: DecodedInspectionAttachment | undefined;
      readonly issues: readonly InspectionJson[];
    };

const RUN_PAGE_SIZE = 100;
const decodedRuns = new WeakMap<InspectionFactSource, Map<string, LoadedInspectionRun>>();
const decodedAssertions = new WeakMap<DecodedInspectionAttachment, InspectionAssertionsRead>();

function readInspectionRun(source: InspectionFactSource, runId: string): LoadedInspectionRun | undefined {
  let cache = decodedRuns.get(source);
  if (cache === undefined) decodedRuns.set(source, (cache = new Map()));
  const cached = cache.get(runId);
  if (cached !== undefined) return cached;
  const physical = source.readSealedRunCore(runId);
  if (physical === undefined) return undefined;
  const decoded = decodeInspectionRun(source, physical);
  cache.set(runId, decoded);
  return decoded;
}

/**
 * Pins the source cutoff, exhausts the fixed Run-summary pagination, then
 * reads and strictly decodes every Run Core in that exact sealed generation.
 */
// @concord-code
// @concord-implements docs/feature/inspection/architecture.md
// @concord-implements docs/feature/inspection/use-case/inspection-check-completeness.md
export function loadInspectionRuns(source: InspectionFactSource): readonly LoadedInspectionRun[] {
  const cutoff = source.cutoff();
  const summaries: SealedRunSummary[] = [];
  const seen = new Set<string>();
  let expectedRunCount: number | undefined;
  let afterRunId = "";

  for (;;) {
    const page = source.readSealedRunSummaryPage(afterRunId, RUN_PAGE_SIZE, cutoff.identity);
    if (
      page.cutoff.identity !== cutoff.identity ||
      (expectedRunCount !== undefined && page.cutoff.runCount !== expectedRunCount)
    ) {
      throw factsError("Run inventory changed its pinned cutoff or count");
    }
    expectedRunCount ??= page.cutoff.runCount;
    if (page.afterRunId !== afterRunId) {
      throw factsError("Run pagination returned a different cursor");
    }
    let previous = afterRunId;
    for (const summary of page.summaries) {
      if (summary.runId <= previous || seen.has(summary.runId)) {
        throw factsError("Run pagination is not strictly ordered");
      }
      seen.add(summary.runId);
      summaries.push(summary);
      previous = summary.runId;
    }
    if (page.nextAfterRunId === null) break;
    if (
      page.summaries.length === 0 ||
      page.nextAfterRunId !== page.summaries.at(-1)!.runId ||
      page.nextAfterRunId === afterRunId
    ) {
      throw factsError("Run pagination returned an invalid continuation cursor");
    }
    afterRunId = page.nextAfterRunId;
  }

  if (summaries.length !== expectedRunCount) {
    throw factsError("Run pagination did not close the pinned sealed cutoff");
  }
  return summaries.map((summary) => {
    const run = readInspectionRun(source, summary.runId);
    if (run === undefined) {
      throw factsError(`Sealed Run ${summary.runId} disappeared from the pinned cutoff`);
    }
    return run;
  });
}

/** Reads an explicit Run selection without changing its caller order. */
export function loadSelectedInspectionRuns(
  source: InspectionFactSource,
  runIds: readonly string[],
): readonly LoadedInspectionRun[] {
  const cutoff = source.cutoff();
  const loaded: LoadedInspectionRun[] = [];
  for (const runId of new Set(runIds)) {
    const run = readInspectionRun(source, runId);
    if (run !== undefined) loaded.push(run);
  }
  requireCutoff(source.cutoff(), cutoff);
  return loaded;
}

/** Reads Run create/close facts even when no Attempt Core has been published. */
export function loadInspectionRunResource(
  source: InspectionFactSource,
  runId: string,
): LoadedInspectionRunResource | undefined {
  const cutoff = source.cutoff();
  const resource = source.readRunResource(runId);
  if (resource === undefined) return undefined;
  const published = readInspectionRun(source, runId);
  if (published !== undefined) validateRunResourceCore(resource, published);
  const originIds = resource.slots.flatMap(({ publication }) =>
    publication.state === "published" ? [publication.originRunId, publication.gradingRunId] : [],
  );
  const supporting = loadSelectedInspectionRuns(source, [...(published === undefined ? [] : [runId]), ...originIds]);
  const index = memberIndex(supporting);
  const publications = new Map<string, SealedRunCore["attempts"][number]>(
    supporting.flatMap((origin) =>
      origin.physical.attempts.map((attempt) => [`${origin.run.runId}\u0000${attempt.attemptId}`, attempt] as const),
    ),
  );
  const members = resource.slots
    .flatMap(({ slotId, publication }): readonly MemberDocument[] => {
      if (publication.state === "pending") return [];
      if (publication.state === "absent") {
        return [
          decodedRight(
            decodeMemberDocument({
              slotId,
              action: absenceMemberAction(publication.reason),
              attempt: null,
              absenceReason: publication.reason,
            }),
            "Run resource absence is invalid",
          ),
        ];
      }
      const origin = index.origins.get(publication.originRunId);
      const attempt = origin?.attempts.get(publication.attemptId);
      const stored = publications.get(`${publication.originRunId}\u0000${publication.attemptId}`);
      if (
        attempt === undefined ||
        stored === undefined ||
        attempt.slotId !== publication.originSlotId ||
        stored.attemptLocator !== publication.attemptLocator ||
        stored.publishedRevision !== publication.publicationIdentity.revision ||
        index.gradings.get(gradingKey(publication))?.run.run.runId !== publication.gradingRunId ||
        (publication.action === "executed" && publication.originRunId !== runId)
      ) {
        throw factsError(`Run ${runId} Slot ${slotId} does not bind a matching published origin Attempt`);
      }
      return [
        decodedRight(
          decodeMemberDocument({
            slotId,
            action: publication.action,
            attempt: { originRunId: publication.originRunId, attemptId: publication.attemptId },
            grading: { runId: publication.gradingRunId, gradingId: publication.gradingId },
          }),
          "Run resource binding is invalid",
        ),
      ];
    })
    .sort((left, right) => compareText(left.slotId, right.slotId));
  requireCutoff(source.cutoff(), cutoff);
  return {
    source,
    resource,
    members: members,
    supporting,
    published,
  };
}

function validateRunResourceCore(resource: ReadableRunResource, published: LoadedInspectionRun): void {
  const run = published.run;
  if (
    run.runId !== resource.runId ||
    run.experimentId !== resource.experimentId ||
    run.startedAt !== Date.parse(resource.startedAt) ||
    run.expectedSlots.length !== resource.slots.length
  ) {
    throw factsError(`Run ${resource.runId} lifecycle resource does not match its published Core`);
  }
  for (const [index, slot] of run.expectedSlots.entries()) {
    const expected = resource.slots[index];
    if (
      expected === undefined ||
      slot.slotId !== expected.slotId ||
      slot.evalId !== expected.evalId ||
      slot.attemptOrdinal !== expected.attemptOrdinal ||
      slot.executionIdentityDigest !== expected.executionIdentityDigest
    ) {
      throw factsError(`Run ${resource.runId} expected Slot does not match its published Core`);
    }
  }
}

/** Strictly decodes Core, then decodes each Attachment only on first use. */
export function decodeInspectionRun(source: InspectionFactSource, physical: SealedRunCore): LoadedInspectionRun {
  const stored = decodeStoredRun(physical);
  if (Result.isFailure(stored)) throw factsError(stored.failure.reason, stored.failure.cause);
  const { run, members, attempts, gradings } = stored.success;

  const localAttemptIds = new Set<string>(attempts.map(({ attemptId }) => attemptId));
  const localGradings = new Set(gradings.map(gradingKey));
  const attachments = physical.attachments.map((attachment): DecodedInspectionAttachment => {
    if (
      attachment.ownerRunId !== run.runId ||
      (attachment.ownerKind === "run" && attachment.ownerAttemptId !== undefined) ||
      (attachment.ownerKind === "attempt" &&
        (attachment.ownerAttemptId === undefined || !localAttemptIds.has(attachment.ownerAttemptId))) ||
      (attachment.ownerKind === "grading" &&
        (attachment.ownerAttemptId === undefined ||
          attachment.ownerGradingId === undefined ||
          !localGradings.has(
            gradingKey({ attemptId: attachment.ownerAttemptId, gradingId: attachment.ownerGradingId }),
          )))
    ) {
      throw factsError("Attachment ownership does not match its sealed Run");
    }
    let rawValue: unknown;
    let parsed = false;
    let value: InspectionJson | undefined;
    return {
      physical: Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(attachment),
          contents: { enumerable: true, get: () => attachmentValueContents(attachment) },
        },
      ) as typeof attachment,
      get rawValue(): unknown {
        if (!parsed) {
          verifyDigest(attachment.canonicalBytes, attachment.canonicalDigest, "Attachment");
          verifyDigest(attachment.logicalInventoryBytes, attachment.inventoryDigest, "Attachment inventory");
          rawValue = parseJson(readAttachmentPayload(attachment, source.readContentPage), "Attachment");
          parsed = true;
        }
        return rawValue;
      },
      get value(): InspectionJson {
        return (value ??= closeAttachmentJson(this.rawValue));
      },
    };
  });

  return {
    source,
    physical,
    run,
    members: members,
    attempts: attempts,
    gradings,
    attachments: attachments,
  };
}

/** Resolves a public locator to its Attempt with the named grading, or the grading made during the execution. */
// @concord-code
// @concord-implements docs/feature/inspection/architecture.md
export function resolveInspectionAttempt(
  source: InspectionFactSource,
  locator: string,
): ResolvedInspectionAttempt | undefined {
  const address = parseGradedLocator(locator);
  if (address === undefined) return undefined;
  const projection = source.findAttemptLocatorCandidates(address.attempt, RUN_PAGE_SIZE);
  if (projection.candidates.length === 0) return undefined;
  if (projection.ambiguous) return undefined;
  const origins = projection.candidates.filter(({ relation }) => relation === "origin");
  if (origins.length !== 1) {
    throw factsError(`Attempt ${locator} indexed projection is invalid`);
  }
  const identity = origins[0]!;
  const runs = loadSelectedInspectionRuns(
    source,
    projection.candidates.map(({ runId }) => runId),
  );
  const byRunId = new Map<string, LoadedInspectionRun>(runs.map((run) => [run.run.runId, run] as const));
  const origin = byRunId.get(identity.originRunId);
  if (origin === undefined) {
    throw factsError(`Attempt ${locator} origin is not a sealed Run`);
  }
  const attempt = origin.attempts.find(
    (candidate) =>
      candidate.attemptId === identity.attemptId &&
      candidate.originRunId === identity.originRunId &&
      encodeAttemptLocator(candidate.attemptId) === address.attempt,
  );
  const executed = origin.gradings.find(
    (candidate) => candidate.attemptId === identity.attemptId && candidate.cause === "executed",
  );
  if (attempt === undefined || executed === undefined) {
    throw factsError(`Attempt ${locator} origin Core is invalid`);
  }

  const targets: InspectionAttemptTarget[] = [];
  const targetRunIds = new Set(
    projection.candidates.flatMap((candidate) =>
      candidate.relation === "target" &&
      candidate.originRunId === identity.originRunId &&
      candidate.attemptId === identity.attemptId
        ? [candidate.runId]
        : [],
    ),
  );
  for (const runId of targetRunIds) {
    const run = byRunId.get(runId);
    if (run === undefined) {
      throw factsError(`Attempt ${locator} target is not a sealed Run`);
    }
    const members = targetMembers(run, attempt);
    if (members.length === 0) {
      throw factsError(`Attempt ${locator} target Core is invalid`);
    }
    for (const member of members) targets.push({ run, member });
  }
  const resolved = {
    attempt,
    origin,
    grading: { document: executed, run: origin },
    locator: encodeGradedLocator(executed),
    targets,
  };
  if (address.gradingId === undefined) return resolved;
  const gradings = attemptGradings(resolved);
  const grading = gradings.find(({ document }) => document.gradingId === address.gradingId);
  if (grading === undefined) {
    throw new InspectionGradingNotFoundError(
      `Attempt ${address.attempt} has no grading ${address.gradingId}. Recorded gradings: ${gradings
        .map(({ document }) => encodeGradedLocator(document))
        .join(", ")}.`,
    );
  }
  return { ...resolved, grading, locator: encodeGradedLocator(grading.document) };
}

/** The Attempt exists, but not with the grading that its locator names. */
export class InspectionGradingNotFoundError extends Error {
  readonly name = "InspectionGradingNotFoundError";
}

/** Every grading of the Attempt in the resolved Runs, in publication order; the one made during the execution is first. */
export function attemptGradings(
  resolved: Pick<ResolvedInspectionAttempt, "attempt" | "origin" | "targets">,
): readonly InspectionGrading[] {
  return [...new Set([resolved.origin, ...resolved.targets.map(({ run }) => run)])]
    .flatMap((run) =>
      run.gradings.flatMap((document, index) =>
        document.attemptId === resolved.attempt.attemptId
          ? [{ document, run, revision: run.physical.gradings[index]!.publishedRevision }]
          : [],
      ),
    )
    .sort((left, right) => left.revision - right.revision)
    .map(({ document, run }) => ({ document, run }));
}

interface InspectionMemberIndex {
  readonly origins: ReadonlyMap<
    string,
    {
      readonly run: LoadedInspectionRun;
      readonly attempts: ReadonlyMap<string, AttemptDocument>;
      readonly members: ReadonlyMap<string, MemberDocument>;
    }
  >;
  readonly gradings: ReadonlyMap<string, InspectionGrading>;
  readonly targets: ReadonlyMap<string, ReadonlyMap<string, readonly InspectionAttemptTarget[]>>;
}

/** A grading ID is unique only within its Attempt. */
function gradingKey(grading: { readonly attemptId: string; readonly gradingId: string }): string {
  return `${grading.attemptId}\u0000${grading.gradingId}`;
}

const memberIndexes = new WeakMap<readonly LoadedInspectionRun[], InspectionMemberIndex>();

function memberIndex(runs: readonly LoadedInspectionRun[]): InspectionMemberIndex {
  const cached = memberIndexes.get(runs);
  if (cached !== undefined) return cached;
  const origins = new Map(
    runs.map((run) => [
      run.run.runId,
      {
        run,
        attempts: new Map(run.attempts.map((attempt) => [attempt.attemptId, attempt])),
        members: new Map(run.members.map((member) => [member.slotId, member])),
      },
    ]),
  );
  const targets = new Map<string, Map<string, InspectionAttemptTarget[]>>();
  for (const run of runs)
    for (const member of run.members) {
      if (member.attempt === null) continue;
      const { originRunId, attemptId } = member.attempt;
      let byAttempt = targets.get(originRunId);
      if (byAttempt === undefined) targets.set(originRunId, (byAttempt = new Map()));
      let members = byAttempt.get(attemptId);
      if (members === undefined) byAttempt.set(attemptId, (members = []));
      members.push({ run, member });
    }
  const gradings = new Map(
    runs.flatMap((run) => run.gradings.map((document) => [gradingKey(document), { document, run }] as const)),
  );
  const index = { origins, gradings, targets };
  memberIndexes.set(runs, index);
  return index;
}

/** Resolves already loaded facts through one shared identity index. */
export function resolveInspectionMemberAttempt(
  runs: readonly LoadedInspectionRun[],
  target: LoadedInspectionRun,
  member: MemberDocument,
): ResolvedInspectionAttempt | undefined {
  if (member.attempt === null) return undefined;
  const index = memberIndex(runs);
  const origin = index.origins.get(member.attempt.originRunId);
  const attempt = origin?.attempts.get(member.attempt.attemptId);
  const grading = memberGrading(index, member);
  if (
    origin === undefined ||
    attempt === undefined ||
    grading === undefined ||
    attempt.originRunId !== member.attempt.originRunId
  )
    return undefined;
  const targets = index.targets.get(attempt.originRunId)?.get(attempt.attemptId) ?? [];
  const targetMember = index.origins.get(target.run.runId)?.members.get(member.slotId);
  if (
    targetMember?.attempt?.originRunId !== attempt.originRunId ||
    targetMember.attempt.attemptId !== attempt.attemptId
  )
    return undefined;
  return { attempt, origin: origin.run, grading, locator: encodeGradedLocator(grading.document), targets };
}

function memberGrading(
  index: InspectionMemberIndex,
  member: Extract<MemberDocument, { readonly attempt: object }>,
): InspectionGrading | undefined {
  const grading = index.gradings.get(
    gradingKey({ attemptId: member.attempt.attemptId, gradingId: member.grading.gradingId }),
  );
  return grading?.run.run.runId === member.grading.runId ? grading : undefined;
}

/** Resolves the result shown at one planned position of a loaded Run. */
export function resolveInspectionPosition(
  runs: readonly LoadedInspectionRun[],
  position: { readonly runId: string; readonly plannedAttemptId: string },
): ResolvedInspectionAttempt | undefined {
  const target = memberIndex(runs).origins.get(position.runId);
  const member = target?.members.get(position.plannedAttemptId);
  return target === undefined || member === undefined
    ? undefined
    : resolveInspectionMemberAttempt(runs, target.run, member);
}

/** A target binding does not require the target to have published its own Run Core. */
export function resolveInspectionResourceMemberAttempt(
  target: LoadedInspectionRunResource,
  member: MemberDocument,
): ResolvedInspectionAttempt | undefined {
  if (member.attempt === null) return undefined;
  const index = memberIndex(target.supporting);
  const origin = index.origins.get(member.attempt.originRunId);
  const attempt = origin?.attempts.get(member.attempt.attemptId);
  const grading = memberGrading(index, member);
  if (origin === undefined || attempt === undefined || grading === undefined) return undefined;
  const targets = index.targets.get(attempt.originRunId)?.get(attempt.attemptId) ?? [];
  return { attempt, origin: origin.run, grading, locator: encodeGradedLocator(grading.document), targets };
}

/** Execution facts belong to the Attempt; Assertions, Judge usage and notes belong to the resolved grading. */
export function attemptAttachment(
  resolved: ResolvedInspectionAttempt,
  family: string,
): DecodedInspectionAttachment | undefined {
  const { attemptId, gradingId } = resolved.grading.document;
  return (
    resolved.origin.attachments.find(
      ({ physical }) =>
        physical.ownerKind === "attempt" && physical.ownerAttemptId === attemptId && physical.family === family,
    ) ??
    resolved.grading.run.attachments.find(
      ({ physical }) =>
        physical.ownerKind === "grading" &&
        physical.ownerAttemptId === attemptId &&
        physical.ownerGradingId === gradingId &&
        physical.family === family,
    )
  );
}

export function runAttachment(run: LoadedInspectionRun, family: string): DecodedInspectionAttachment | undefined {
  return run.attachments.find(({ physical }) => physical.ownerKind === "run" && physical.family === family);
}

/** Reads only the current logical Assertions family, preserving failure state. */
// @concord-code
// @concord-implements docs/feature/assertions/README.md
// @concord-implements docs/feature/inspection/README.md
export function readInspectionAssertions(resolved: ResolvedInspectionAttempt): InspectionAssertionsRead {
  const attachment = attemptAttachment(resolved, NiceEvalRecordAttachments.assertions.family);
  if (attachment === undefined) {
    if (resolved.grading.run.physical.source === "archive")
      return { state: "not-archived" as const, issues: [], attachment: undefined };
    return {
      state: "not-recorded" as const,
      issues: [issue("assertions-not-recorded", resolved.locator)],
      attachment: undefined,
    };
  }
  if (attachment.physical.familyRevision !== NiceEvalCurrentRecordAttachments.assertions.revision) {
    throw new InspectionUnsupportedFormatError(
      "unsupported-format: This Record was written by an older NiceEval version. Rerun the Experiment with the current version.",
    );
  }
  const cached = decodedAssertions.get(attachment);
  if (cached !== undefined) return cached;
  const decoded = decodeCurrentAssertions(attachment);
  if (decoded === undefined) {
    return {
      state: "failed" as const,
      attachment,
      issues: [issue("assertions-current-invalid", resolved.locator)],
    };
  }
  const result = {
    state: "available" as const,
    attachment,
    value: decoded.value,
    contents: decoded.contents,
    issues: [],
  };
  decodedAssertions.set(attachment, result);
  return result;
}

function decodeCurrentAssertions(attachment: DecodedInspectionAttachment):
  | {
      readonly value: AssertionsAttachment;
      readonly contents: WeakMap<object, PersistedContentMetadata>;
    }
  | undefined {
  const definition = NiceEvalRecordAttachments.assertions;
  const byHandle = new Map(attachment.physical.contents.map((content) => [content.logicalHandle, content]));
  const handles = new Map<string, RecordContentHandle>();
  const contents = new WeakMap<object, PersistedContentMetadata>();
  const usedContent = new Set<string>();
  const hydrated = hydrateRecordAttachmentCurrentWithClosure(definition, attachment.rawValue, {
    content: (token, declaration) => {
      const logicalHandle = exactMarker(token, "$niceeval.record.content");
      if (logicalHandle === undefined && !hasOwnMarker(token, "$niceeval.record.content")) {
        return Result.succeed(undefined);
      }
      if (typeof logicalHandle !== "string") {
        return Result.fail({ code: "current-content-bind-failed" as const });
      }
      const metadata = byHandle.get(logicalHandle);
      if (
        metadata === undefined ||
        (declaration.maximumBytes !== undefined && metadata.byteLength > declaration.maximumBytes)
      ) {
        return Result.fail({ code: "current-content-bind-failed" as const });
      }
      let handle = handles.get(logicalHandle);
      if (handle === undefined) {
        handle = mintRecordContentHandle(declaration.kind);
        handles.set(logicalHandle, handle);
        contents.set(handle, metadata);
      }
      usedContent.add(logicalHandle);
      return Result.succeed(handle);
    },
    reference: (token, declaration) => {
      const marker = exactMarker(token, "$niceeval.record.reference");
      if (marker === undefined && !hasOwnMarker(token, "$niceeval.record.reference")) {
        return Result.succeed(undefined);
      }
      if (typeof marker !== "object" || marker === null || Array.isArray(marker)) {
        return Result.fail({ code: "current-reference-bind-failed" as const });
      }
      const value = marker as Record<string, unknown>;
      if (
        Reflect.ownKeys(value).length !== 3 ||
        value.owner !== declaration.definition.owner ||
        value.family !== declaration.definition.family ||
        !("value" in value)
      ) {
        return Result.fail({ code: "current-reference-bind-failed" as const });
      }
      return Result.succeed(
        mintRecordAttachmentReference(
          RecordAttachmentReference.to(declaration.definition, declaration.valueSchema),
          value.value,
        ),
      );
    },
  });
  if (Result.isFailure(hydrated) || usedContent.size !== attachment.physical.contents.length) {
    return undefined;
  }

  const references = new Map<string, { readonly owner: string; readonly family: string }>();
  for (const reference of hydrated.success.closure.references) {
    const wire = recordAttachmentReferenceWire(reference);
    if (wire === undefined) return undefined;
    references.set(`${wire.owner}\u0000${wire.family}`, { owner: wire.owner, family: wire.family });
  }
  const ordered = [...references.values()].sort(
    (left, right) => compareText(left.owner, right.owner) || compareText(left.family, right.family),
  );
  if (ordered.length !== attachment.physical.references.length) return undefined;
  for (let ordinal = 0; ordinal < ordered.length; ordinal += 1) {
    const logical = ordered[ordinal]!;
    const physical = attachment.physical.references[ordinal]!;
    if (physical.ordinal !== ordinal || physical.owner !== logical.owner || physical.family !== logical.family) {
      return undefined;
    }
  }
  return { value: hydrated.success.value, contents };
}

function targetMembers(run: LoadedInspectionRun, attempt: AttemptDocument): readonly MemberDocument[] {
  return run.members.filter(
    (member) =>
      member.attempt !== null &&
      member.attempt.originRunId === attempt.originRunId &&
      member.attempt.attemptId === attempt.attemptId,
  );
}

function requireCutoff(
  actual: ReturnType<InspectionFactSource["cutoff"]>,
  expected: ReturnType<InspectionFactSource["cutoff"]>,
): void {
  if (actual.storeGeneration !== expected.storeGeneration || actual.revision !== expected.revision) {
    throw factsError("Inspection source changed its pinned sealed cutoff");
  }
}

function parseJson(bytes: Uint8Array, owner: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch (cause) {
    throw factsError(`${owner} is not canonical UTF-8 JSON`, cause);
  }
}

function closeAttachmentJson(value: unknown): InspectionJson {
  const closed = closeInspectionJson(value);
  if (isInspectionCodecError(closed)) {
    throw factsError(`Attachment is invalid: ${closed.reason}`);
  }
  return closed;
}

function decodedRight<A>(decoded: Result.Result<A, unknown>, reason: string): A {
  if (Result.isFailure(decoded)) throw factsError(reason, decoded.failure);
  return decoded.success;
}

function exactMarker(value: unknown, key: string): unknown | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 1 || keys[0] !== key) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable === true && "value" in descriptor ? descriptor.value : undefined;
}

function hasOwnMarker(value: unknown, key: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, key)
  );
}

function issue(code: string, locator: string): InspectionJson {
  return { code, locator };
}

function factsError(reason: string, cause?: unknown): Error {
  return new Error(reason, cause === undefined ? undefined : { cause });
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function verifyDigest(bytes: Uint8Array, digest: string, label: string): void {
  if (new InspectionSha256().update(bytes).digestHex() !== digest) throw factsError(`${label} digest is invalid`);
}
