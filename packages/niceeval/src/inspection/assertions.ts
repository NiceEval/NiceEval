// @concord-file
// @concord-implements docs/feature/inspection/README.md
// @concord-implements docs/feature/assertions/README.md
export { AssertionContentReferenceSchema } from "./assertion-content.ts";
import { assertionTitle } from "../assertions/record/title.ts";
import { InspectionExecutionTraceError, type ExecutionTraceDetailResult } from "./execution-traces.ts";
import {
  readAgentJudgeAudit,
  AgentJudgeAuditValidationError,
  invalidAgentJudgeAudit,
  decodeAgentJudgeEnvelope,
  decodeAgentJudgeTrace,
} from "../assertions/agent-judge-audit.ts";
import { Result, Schema } from "effect";
import { isRecord } from "../shared/objects.ts";
import { isRecordContentHandle } from "../record/attachment/content.ts";
import type {
  AssertionFactValue as RecordedAssertionFactValue,
  MatcherQueryArtifact as RecordedMatcherQueryArtifact,
  MatcherSourceSnapshot as RecordedMatcherSourceSnapshot,
} from "../assertions/record/model.ts";
import {
  projectObservedSourceEvents,
  type ObservedEventLedgerRow,
  type ObservedToolOccurrenceLedgerRow,
} from "../o11y/derive.ts";
import type { AssertionsAttachment } from "../record/family/assertions/schema.ts";
import type { SourceReceiptLimitation } from "../record/family/source-receipt/index.ts";
import type { PersistedContentMetadata } from "../record/sqlite/index.ts";
import { closeInspectionJson, isInspectionCodecError, type InspectionJson } from "./codec.ts";
import { InspectionSha256, encodeBase64Bytes } from "./bytes.ts";
import type { InspectionAssertionsRead } from "./facts.ts";
import { AssertionDetailResultSchema, type AssertionDetailResult } from "./assertion-result.ts";
import {
  AssertionRows,
  AssertionStoredContent,
  projectAssertionPage,
  type AssertionPage,
  type AssertionPagePlan,
} from "./assertion-page.ts";
import { readJudgeMaterial } from "../assertions/judge-material.ts";
import { readScoreMatchAudit } from "../assertions/score-match-audit.ts";
import type { ScoreMatchAuditImageContent } from "../assertions/score-match-audit.ts";
import type { InspectionAssertionImage } from "./reader-types.ts";
import type { ArchivedGrading } from "../run/archive/index.ts";
import type { InspectionFactSource } from "./source.ts";
import type { InspectionAgentTurnsRead } from "./trace.ts";
import { toolCommandPreview, toolCommandText, type InspectionToolCommandPreview } from "./tool-command.ts";

const CONTENT_PAGE_SIZE = 64;

type AssertionsRead =
  | { readonly state: "not-recorded" | "not-archived" }
  | { readonly state: "invalid"; readonly issues: readonly InspectionJson[] }
  | {
      readonly state: "available";
      readonly value: {
        readonly entries: readonly AssertionEntry[];
        readonly sourceSites: readonly AssertionSourceSite[];
      };
      readonly contents: WeakMap<object, PersistedContentMetadata>;
    };

type AssertionEntry = AssertionsAttachment["entries"][number];
type AssertionEvaluation = AssertionEntry["evaluation"];
type AssertionSourceSite = AssertionsAttachment["sourceSites"][number];
type MatcherAssertionEvaluation = Exclude<AssertionEvaluation, { readonly kind: "ordinary" }>;
type MatcherAssertionEntry = Omit<AssertionEntry, "evaluation"> & {
  readonly evaluation: MatcherAssertionEvaluation;
};

/** Compact, stable entry IDs and source positions for `attempt.get`. */
export function projectAttemptAssertionIndex(input: InspectionAssertionsRead): InspectionJson {
  const assertions = readCurrentAssertions(input);
  if (assertions.state !== "available") {
    return closeJson({
      state: assertions.state,
      entries: [],
      ...(assertions.state === "invalid" ? { issues: assertions.issues } : {}),
    });
  }
  return closeJson({
    state: "available" as const,
    entries: assertions.value.entries.map((entry) => ({
      entryId: entry.entryId,
      display: entry.display,
      sourceSites: projectSourceSites(assertions.value.sourceSites, entry.entryId),
    })),
  });
}

/**
 * Projects one exact current Assertion revision. Undefined means the entry ID
 * does not exist in this sealed attachment; callers must surface selection
 * missing rather than selecting by ordinal, label, or source position.
 */
export function projectAttemptAssertionDetail(
  source: InspectionFactSource,
  input: InspectionAssertionsRead,
  agentTurns: () => InspectionAgentTurnsRead,
  entryId: string,
  projection: "full" | "compact",
  page: AssertionPage,
) {
  const assertions = readCurrentAssertions(input);
  if (assertions.state !== "available") {
    const result = closeJson({
      entryId,
      state: assertions.state,
      ...(assertions.state === "invalid" ? { issues: assertions.issues } : {}),
      sourceSites: [],
      check: missingCheck(entryId, assertions.state),
      matcher: missingMatcher(assertions.state),
    });
    return decodeAssertionPage(entryId, { value: result }, page);
  }
  const entry = assertions.value.entries.find((candidate) => candidate.entryId === entryId);
  if (entry === undefined) return undefined;
  const turns = () =>
    projection === "full" && entry.evaluation.kind !== "ordinary" ? agentTurns() : { state: "not-recorded" as const };
  return projectAssertionDetail(source, assertions, turns, entry, projection, page);
}

/** An archive keeps the name and the conclusion of an Assertion, and none of its evidence. */
export function projectArchivedAssertion({ entryId, ...conclusion }: ArchivedGrading["assertions"][number]) {
  return decodeAssertionDetail({
    entryId,
    state: "not-archived",
    conclusion,
    sourceSites: [],
    check: missingCheck(entryId, "not-archived"),
    matcher: missingMatcher("not-archived"),
  });
}

export function projectAttemptAssertionList<A>(
  source: InspectionFactSource,
  input: InspectionAssertionsRead,
  agentTurns: InspectionAgentTurnsRead,
  projection: "full" | "compact",
  readEntry: (entryId: AssertionEntry["entryId"], project: () => AssertionDetailResult) => A,
): readonly A[] {
  const assertions = readCurrentAssertions(input);
  if (assertions.state !== "available") return [];
  return assertions.value.entries.map((entry) =>
    readEntry(entry.entryId, () =>
      decodeAssertionDetail(
        projectAssertionValue(source, assertions, () => agentTurns, entry, projection) as InspectionJson,
      ),
    ),
  );
}

const latestAssertionPage = new WeakMap<
  InspectionFactSource,
  { readonly entry: AssertionEntry; readonly projection: "full" | "compact"; readonly plan: AssertionPagePlan }
>();

function projectAssertionDetail(
  source: InspectionFactSource,
  assertions: Extract<AssertionsRead, { readonly state: "available" }>,
  agentTurns: () => InspectionAgentTurnsRead,
  entry: AssertionEntry,
  projection: "full" | "compact",
  page: AssertionPage,
) {
  let selected = latestAssertionPage.get(source);
  if (selected?.entry !== entry || selected.projection !== projection) {
    selected = {
      entry,
      projection,
      plan: { value: projectAssertionValue(source, assertions, agentTurns, entry, projection, true) },
    };
    latestAssertionPage.set(source, selected);
  }
  return decodeAssertionPage(entry.entryId, selected.plan, page);
}

function decodeAssertionPage(entryId: string, plan: AssertionPagePlan, page: AssertionPage) {
  const result = projectAssertionPage(entryId, plan, page);
  return result.kind === "paged" ? result.value : decodeAssertionDetail(result.value);
}

function projectAssertionValue(
  source: InspectionFactSource,
  assertions: Extract<AssertionsRead, { readonly state: "available" }>,
  agentTurns: () => InspectionAgentTurnsRead,
  entry: AssertionEntry,
  projection: "full" | "compact",
  lazyRows = false,
): unknown {
  if (projection === "compact") {
    return closeJson({
      projection: "compact",
      entryId: entry.entryId,
      display: entry.display,
      entry: {
        entryId: entry.entryId,
        display: entry.display,
        decision: entry.decision,
        ...evaluatorFailureFields(entry),
        contribution: entry.contribution,
        evaluation: { observed: entry.evaluation.observed },
        explanationRetention: entry.explanationRetention,
      },
      check: projectCheck(entry),
      matcher: { state: "compact" },
    });
  }
  let body: unknown;
  let matcher: unknown;
  const result = {
    entryId: entry.entryId,
    display: entry.display,
    get entry() {
      return (body ??= projectEntry(source, entry, assertions.contents, assertions.value.entries, lazyRows));
    },
    sourceSites: projectSourceSites(assertions.value.sourceSites, entry.entryId),
    check: projectCheck(entry),
    get matcher() {
      return (matcher ??= projectMatcher(entry, agentTurns(), projection, lazyRows));
    },
  };
  return lazyRows ? result : closeJson(result);
}

/** Pages sealed Assertion Content through the existing execution-evidence selector. */
export function projectAssertionContentDetail(
  source: InspectionFactSource,
  input: InspectionAssertionsRead,
  selector: { readonly evidenceId: string; readonly offset: number | undefined; readonly limit: number | undefined },
): ExecutionTraceDetailResult | undefined {
  const assertions = readCurrentAssertions(input);
  if (assertions.state !== "available") return undefined;
  let selected: { entry: AssertionEntry; metadata: PersistedContentMetadata } | undefined;
  const visit = (value: unknown, entry: AssertionEntry): void => {
    if (isRecordContentHandle(value)) {
      const metadata = assertions.contents.get(value);
      if (metadata?.contentId === selector.evidenceId) selected = { entry, metadata };
      return;
    }
    if (Array.isArray(value)) for (const child of value) visit(child, entry);
    else if (typeof value === "object" && value !== null) for (const child of Object.values(value)) visit(child, entry);
  };
  for (const entry of assertions.value.entries) visit(entry, entry);
  if (selected === undefined) return undefined;
  const { entry, metadata } = selected;
  const offset = selector.offset ?? 0;
  const limit = selector.limit ?? 64 * 1024;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > metadata.byteLength ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 256 * 1024
  ) {
    throw new InspectionExecutionTraceError(
      "inspection-request-invalid",
      "Assertion Content offset or limit is invalid.",
    );
  }
  const bytes = readSealedBytes(source, metadata).subarray(offset, Math.min(metadata.byteLength, offset + limit));
  return {
    kind: "execution-evidence",
    evidenceId: metadata.contentId,
    eventId: entry.entryId,
    traceId: metadata.contentId,
    key: "assertion-content",
    label: "Assertion Content",
    artifactId: metadata.contentId,
    pointer: "",
    artifactSha256: metadata.digest,
    targetSha256: metadata.digest,
    targetByteLength: metadata.byteLength,
    offset,
    base64: encodeBase64Bytes(bytes),
    nextOffset: offset + bytes.byteLength < metadata.byteLength ? offset + bytes.byteLength : null,
  };
}

function isAgentJudgeEntry(entry: AssertionEntry): boolean {
  return (
    entry.criterion.state === "available" &&
    entry.criterion.value.kind === "builtin" &&
    entry.criterion.value.id === "agent-judge-measurement"
  );
}

function isScoreMatchEntry(entry: AssertionEntry): boolean {
  return (
    entry.criterion.state === "available" &&
    entry.criterion.value.kind === "builtin" &&
    entry.criterion.value.id === "llm-measurement"
  );
}

function readAgentJudgeEntry(
  source: InspectionFactSource,
  entry: AssertionEntry,
  contentMetadata: WeakMap<object, PersistedContentMetadata>,
  entries: readonly AssertionEntry[],
) {
  const readEnvelope = (candidate: AssertionEntry) => {
    const material = candidate.materials.evidence.at(-1);
    if (material?.kind !== "content" || material.encoding !== "json" || !isRecordContentHandle(material.content))
      throw new AgentJudgeAuditValidationError("Missing Agent Judge audit");
    const metadata = contentMetadata.get(material.content);
    if (metadata === undefined) throw new AgentJudgeAuditValidationError("Missing Agent Judge Content");
    const bytes = readSealedBytes(source, metadata);
    if (bytes.byteLength !== material.byteLength)
      throw new AgentJudgeAuditValidationError("Invalid Agent Judge Content length");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  };
  const raw = readEnvelope(entry);
  const decoded = decodeAgentJudgeEnvelope(raw);
  const root = entries[decoded.trace.entryIndex];
  if (root === undefined) throw new AgentJudgeAuditValidationError("Missing Agent Judge root");
  const traceMaterial = root.materials.evidence.at(-2);
  if (
    traceMaterial?.kind !== "content" ||
    traceMaterial.encoding !== "json" ||
    !isRecordContentHandle(traceMaterial.content)
  )
    throw new AgentJudgeAuditValidationError("Missing Agent Judge trajectory");
  const traceMetadata = contentMetadata.get(traceMaterial.content);
  if (traceMetadata === undefined) throw new AgentJudgeAuditValidationError("Missing Agent Judge trajectory Content");
  const trace = decodeAgentJudgeTrace(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readSealedBytes(source, traceMetadata))),
  );
  const images: { readonly mediaType: string; readonly bytes: Uint8Array }[] = [];
  const imageBytes = new Map<number, Uint8Array>();
  for (const descriptor of trace.images) {
    const image = root.materials.evidence[descriptor.evidenceIndex];
    if (image?.kind !== "content" || image.encoding !== "binary" || !isRecordContentHandle(image.content))
      throw new AgentJudgeAuditValidationError("Missing Agent Judge image");
    const metadata = contentMetadata.get(image.content);
    if (metadata === undefined || metadata.byteLength !== image.byteLength)
      throw new AgentJudgeAuditValidationError("Missing Agent Judge image Content");
    const bytes = readSealedBytes(source, metadata);
    images[descriptor.evidenceIndex] = { mediaType: descriptor.mediaType, bytes };
    imageBytes.set(descriptor.evidenceIndex, bytes);
  }
  const read = readAgentJudgeAudit(
    raw,
    observedMeasurement(entry.evaluation.observed),
    (index) => {
      if (entries[index] !== root) throw new AgentJudgeAuditValidationError("Invalid Agent Judge reference");
      return trace;
    },
    images,
  );
  return { read, trace, traceMetadata, imageBytes };
}

function readScoreMatchImageEntry(
  source: InspectionFactSource,
  entry: AssertionEntry,
  contentMetadata: WeakMap<object, PersistedContentMetadata>,
) {
  const auditMaterial = entry.materials.evidence.at(-1);
  if (
    auditMaterial?.kind !== "content" ||
    auditMaterial.encoding !== "json" ||
    !isRecordContentHandle(auditMaterial.content)
  )
    return undefined;
  const auditMetadata = contentMetadata.get(auditMaterial.content);
  if (auditMetadata === undefined || auditMetadata.byteLength !== auditMaterial.byteLength)
    throw new Error("Invalid Judge audit metadata");
  const rawAudit = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readSealedBytes(source, auditMetadata)));
  const imageMaterials = entry.materials.evidence.slice(0, -1);
  const descriptors = JSON.parse(rawAudit.content.join(""))?.images;
  const imageContent = imageMaterials.map((material, evidenceIndex): ScoreMatchAuditImageContent => {
    if (material.kind !== "content" || material.encoding !== "binary" || !isRecordContentHandle(material.content))
      throw new Error("Invalid Judge image material");
    const metadata = contentMetadata.get(material.content);
    if (metadata === undefined || metadata.byteLength !== material.byteLength)
      throw new Error("Invalid Judge image metadata");
    return {
      evidenceIndex,
      mediaType: descriptors?.[evidenceIndex]?.mediaType,
      bytes: readSealedBytes(source, metadata),
    } as ScoreMatchAuditImageContent;
  });
  const decoded = readScoreMatchAudit(rawAudit, observedMeasurement(entry.evaluation.observed), imageContent);
  return { decoded, imageContent };
}

function projectImageSlice(
  image: {
    readonly imageId: string;
    readonly mediaType: "image/png" | "image/jpeg";
    readonly byteLength: number;
    readonly sha256: string;
    readonly label?: string;
  },
  bytes: Uint8Array,
  offset: number,
  limit: number,
): InspectionJson {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > bytes.length ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 256 * 1024
  )
    return closeJson({ state: "invalid" });
  const nextOffset = Math.min(bytes.length, offset + limit);
  return closeJson({
    state: "available",
    imageId: image.imageId,
    mediaType: image.mediaType,
    byteLength: image.byteLength,
    sha256: image.sha256,
    ...(image.label === undefined ? {} : { label: image.label }),
    offset,
    base64: base64(bytes.subarray(offset, nextOffset)),
    nextOffset: nextOffset === bytes.length ? null : nextOffset,
  });
}

export function projectAttemptAssertionImageIndex(
  source: InspectionFactSource,
  input: InspectionAssertionsRead,
): ReadonlyMap<string, readonly InspectionAssertionImage[]> {
  const result = new Map<string, readonly InspectionAssertionImage[]>();
  const assertions = readCurrentAssertions(input);
  if (assertions.state !== "available") return result;
  for (const entry of assertions.value.entries) {
    try {
      if (isAgentJudgeEntry(entry)) {
        const { read } = readAgentJudgeEntry(source, entry, assertions.contents, assertions.value.entries);
        if (read.state === "available" && read.trace.images.length > 0) {
          result.set(
            entry.entryId,
            read.trace.images.map(({ imageId, mediaType, byteLength, sha256, paths, label }) => ({
              imageId,
              mediaType,
              byteLength,
              sha256,
              paths: [...paths],
              ...(label === undefined ? {} : { label }),
            })),
          );
        }
        continue;
      }
      if (
        isScoreMatchEntry(entry) &&
        entry.materials.evidence.some((material) => material.kind === "content" && material.encoding === "binary")
      ) {
        const loaded = readScoreMatchImageEntry(source, entry, assertions.contents);
        if (loaded !== undefined && loaded.decoded.state === "available" && loaded.decoded.audit.kind === "images") {
          result.set(
            entry.entryId,
            loaded.decoded.audit.images.map(({ imageId, mediaType, byteLength, sha256, paths, label }) => ({
              imageId,
              mediaType,
              byteLength,
              sha256,
              paths: [...paths],
              ...(label === undefined ? {} : { label }),
            })),
          );
        }
      }
    } catch {
      // Invalid or unreadable audit entries simply surface no validated images here.
    }
  }
  return result;
}

export function projectAttemptAssertionImage(
  source: InspectionFactSource,
  input: InspectionAssertionsRead,
  entryId: string,
  imageId: string,
  offset = 0,
  limit = 256 * 1024,
): InspectionJson | undefined {
  const assertions = readCurrentAssertions(input);
  if (assertions.state !== "available") return closeJson({ state: assertions.state });
  const entry = assertions.value.entries.find((candidate) => candidate.entryId === entryId);
  if (entry === undefined) return undefined;
  try {
    if (isAgentJudgeEntry(entry)) {
      const { read, imageBytes } = readAgentJudgeEntry(source, entry, assertions.contents, assertions.value.entries);
      if (read.state !== "available") return closeJson({ state: "invalid" });
      if (read.trace.images.length === 0) return closeJson({ state: "not-recorded" });
      const image = read.trace.images.find((candidate) => candidate.imageId === imageId);
      if (image === undefined) return undefined;
      const bytes = imageBytes.get(image.evidenceIndex);
      if (bytes === undefined) return closeJson({ state: "invalid" });
      return projectImageSlice(image, bytes, offset, limit);
    }
    if (!entry.materials.evidence.some((material) => material.kind === "content" && material.encoding === "binary"))
      return closeJson({ state: "not-recorded" });
    const loaded = readScoreMatchImageEntry(source, entry, assertions.contents);
    if (loaded === undefined) return closeJson({ state: "not-recorded" });
    const { decoded, imageContent } = loaded;
    if (decoded.state !== "available" || decoded.audit.kind !== "images") return closeJson({ state: "invalid" });
    const image = decoded.audit.images.find((candidate) => candidate.imageId === imageId);
    if (image === undefined) return undefined;
    const bytes = imageContent[image.evidenceIndex]!.bytes;
    return projectImageSlice(image, bytes, offset, limit);
  } catch {
    return closeJson({ state: "invalid" });
  }
}

function decodeAssertionDetail(input: unknown): AssertionDetailResult {
  const decoded = Schema.decodeUnknownResult(AssertionDetailResultSchema, {
    errors: "all",
    onExcessProperty: "error",
  })(input);
  if (Result.isFailure(decoded)) throw new Error(`Assertion detail projection is invalid: ${String(decoded.failure)}`);
  return decoded.success;
}

function readCurrentAssertions(input: InspectionAssertionsRead): AssertionsRead {
  if (input.state === "not-recorded" || input.state === "not-archived") {
    return { state: input.state };
  }
  if (input.state !== "available") {
    return { state: "invalid" as const, issues: input.issues };
  }
  return {
    state: "available" as const,
    value: input.value as unknown as {
      readonly entries: readonly AssertionEntry[];
      readonly sourceSites: readonly AssertionSourceSite[];
    },
    contents: input.contents,
  };
}

function projectSourceSites(sites: readonly AssertionSourceSite[], entryId: string): InspectionJson {
  return closeJson(
    sites
      .filter((site) => site.entryId === entryId)
      .slice()
      .sort((left, right) => left.sourceOrder - right.sourceOrder)
      .map((site) => ({
        entryId: site.entryId,
        sourceOrder: site.sourceOrder,
        role: site.role,
        source: projectReferenceValue(site.source),
        start: { line: site.start.line, column: site.start.column },
        end: { line: site.end.line, column: site.end.column },
      })),
  );
}

function projectReferenceValue(reference: { readonly value: unknown }): InspectionJson {
  return closeJson(reference.value);
}

function evaluatorFailureFields(entry: AssertionEntry) {
  if (entry.decision.reason !== "evaluator-failed") return {};
  return {
    evaluatorFailure:
      entry.evaluatorFailure === undefined
        ? { state: "not-recorded" as const }
        : { state: "recorded" as const, ...entry.evaluatorFailure },
  };
}

function projectEntry(
  source: InspectionFactSource,
  entry: AssertionEntry,
  contentMetadata: WeakMap<object, PersistedContentMetadata>,
  entries: readonly AssertionEntry[],
  paged: boolean,
): unknown {
  const projectedEntry = { ...entry, ...evaluatorFailureFields(entry) };
  if (isAgentJudgeEntry(entry)) {
    const projected = projectSealedValue(source, projectedEntry, contentMetadata, true) as Readonly<
      Record<string, InspectionJson>
    >;
    try {
      const { read, traceMetadata } = readAgentJudgeEntry(source, entry, contentMetadata, entries);
      return {
        ...projected,
        agentJudgeAudit:
          read.state === "available"
            ? {
                state: "available",
                audit: {
                  ...read.audit,
                  trace: {
                    id: traceMetadata.contentId,
                    byteLength: traceMetadata.byteLength,
                    sha256: traceMetadata.digest,
                  },
                  ...(read.trace.images.length === 0 ? {} : { images: read.trace.images }),
                },
              }
            : read,
      };
    } catch (error) {
      return { ...projected, agentJudgeAudit: invalidAgentJudgeAudit(error) };
    }
  }
  const currentJudge =
    entry.criterion.state === "available" &&
    entry.criterion.value.kind === "builtin" &&
    entry.criterion.value.id === "judge-measurement";
  const currentScoreMatch =
    entry.criterion.state === "available" &&
    entry.criterion.value.kind === "builtin" &&
    entry.criterion.value.id === "llm-measurement";
  if (currentScoreMatch) {
    const hasImages = entry.materials.evidence.some(
      (material) => material.kind === "content" && material.encoding === "binary",
    );
    const projected = projectSealedValue(source, projectedEntry, contentMetadata, hasImages, paged) as Readonly<
      Record<string, InspectionJson>
    >;
    try {
      const criterionData = entry.criterion.value.data;
      const name = isRecord(criterionData) && typeof criterionData.name === "string" ? criterionData.name : undefined;
      const material = entry.materials.evidence.at(-1);
      if (
        name === undefined ||
        material?.kind !== "content" ||
        material.encoding !== "json" ||
        !isRecordContentHandle(material.content)
      ) {
        return { ...projected, scoreMatchAudit: { state: "invalid" as const } };
      }
      const metadata = contentMetadata.get(material.content);
      if (metadata === undefined) return { ...projected, scoreMatchAudit: { state: "invalid" as const } };
      const bytes = readSealedBytes(source, metadata);
      if (material.byteLength !== bytes.byteLength)
        return { ...projected, scoreMatchAudit: { state: "invalid" as const } };
      const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      return {
        ...projected,
        scoreMatchAudit: readScoreMatchAudit(
          decoded,
          observedMeasurement(entry.evaluation.observed),
          hasImages
            ? entry.materials.evidence.slice(0, -1).map((image, evidenceIndex) => {
                if (image.kind !== "content" || image.encoding !== "binary" || !isRecordContentHandle(image.content))
                  throw new Error("Invalid Judge image material");
                const imageMetadata = contentMetadata.get(image.content);
                if (imageMetadata === undefined || imageMetadata.byteLength !== image.byteLength)
                  throw new Error("Invalid Judge image metadata");
                const imageDescriptor = JSON.parse(decoded.content.join(""))?.images?.[evidenceIndex];
                return {
                  evidenceIndex,
                  mediaType: imageDescriptor?.mediaType,
                  bytes: readSealedBytes(source, imageMetadata),
                } as ScoreMatchAuditImageContent;
              })
            : undefined,
        ),
      };
    } catch {
      return { ...projected, scoreMatchAudit: { state: "invalid" as const } };
    }
  }
  if (!currentJudge) return projectSealedValue(source, projectedEntry, contentMetadata, false, paged);
  const projected = projectSealedValue(source, projectedEntry, contentMetadata, false, paged) as Readonly<
    Record<string, InspectionJson>
  >;
  try {
    const material = entry.materials.source;
    if (material.kind !== "content" || !isRecordContentHandle(material.content)) {
      return { ...projected, judgeMaterial: { state: "invalid" as const } };
    }
    const metadata = contentMetadata.get(material.content);
    if (metadata === undefined) return { ...projected, judgeMaterial: { state: "invalid" as const } };
    const bytes = readSealedBytes(source, metadata);
    if (material.byteLength !== bytes.byteLength || material.encoding !== "json") {
      return { ...projected, judgeMaterial: { state: "invalid" as const } };
    }
    const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const criterionData = entry.criterion.value.data;
    const name = isRecord(criterionData) && typeof criterionData.name === "string" ? criterionData.name : undefined;
    return {
      ...projected,
      judgeMaterial: name === undefined ? { state: "invalid" as const } : readJudgeMaterial(decoded, name),
    };
  } catch {
    return { ...projected, judgeMaterial: { state: "invalid" as const } };
  }
}

/** The number that was sealed for a measured entry. */
export function observedMeasurement(value: RecordedAssertionFactValue): number | undefined {
  if (value.kind !== "fields") return undefined;
  const fields = new Map(value.fields.map((field) => [field.label, field.value]));
  const kind = fields.get("kind");
  const state = fields.get("state");
  const measurement = fields.get("value");
  return kind?.kind === "value" &&
    kind.value === "measurement" &&
    state?.kind === "value" &&
    state.value === "available" &&
    measurement?.kind === "value" &&
    typeof measurement.value === "number"
    ? measurement.value
    : undefined;
}

function projectSealedValue(
  source: InspectionFactSource,
  value: unknown,
  contentMetadata: WeakMap<object, PersistedContentMetadata>,
  deferContent = false,
  paged = false,
): unknown {
  if (isRecordContentHandle(value)) {
    const metadata = contentMetadata.get(value);
    if (metadata === undefined) throw new Error("Assertion content metadata is invalid");
    return {
      state: "available" as const,
      byteLength: metadata.byteLength,
      sha256: metadata.digest,
      ...(deferContent
        ? { id: metadata.contentId }
        : {
            base64: paged ? new AssertionStoredContent(source, metadata) : base64(readSealedBytes(source, metadata)),
          }),
    };
  }
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (Array.isArray(value))
    return value.map((item) => projectSealedValue(source, item, contentMetadata, deferContent, paged));
  if (typeof value !== "object") throw new Error("Assertion entry contains an unsupported value");
  const output: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    output[key] = projectSealedValue(source, Reflect.get(value, key), contentMetadata, deferContent, paged);
  }
  return output;
}

function projectCheck(entry: AssertionEntry): InspectionJson {
  const expected = policyExpected(entry.policy);
  const observed = entry.evaluation.observed;
  return diagnosticNode(
    assertionTitle(entry),
    entry.decision.result,
    expected,
    observed,
    entry.decision.reason,
    null,
    diagnosticChildren(entry),
  );
}

function diagnosticChildren(entry: AssertionEntry): readonly InspectionJson[] {
  const retained = entry.explanationRetention as { readonly state?: string; readonly value?: unknown };
  const value = retained?.state === "retained" ? retained.value : undefined;
  return value === undefined ? [] : [diagnosticValueNode(value, "diagnostic")];
}

function diagnosticValueNode(value: unknown, label: string): InspectionJson {
  if (isRecord(value) && Array.isArray(value.children)) {
    return diagnosticNode(
      typeof value.label === "string" ? value.label : label,
      typeof value.state === "string" ? value.state : "available",
      value.expected ?? null,
      value.observed ?? value,
      typeof value.reason === "string" ? value.reason : null,
      value.anchor ?? null,
      value.children.map((child) => diagnosticValueNode(child, "diagnostic")),
    );
  }
  if (isRecord(value) && Array.isArray(value.fields)) {
    return diagnosticNode(
      label,
      "available",
      null,
      value,
      null,
      null,
      value.fields.map((field) =>
        isRecord(field)
          ? diagnosticValueNode(field.value, typeof field.label === "string" ? field.label : "diagnostic")
          : diagnosticValueNode(field, "diagnostic"),
      ),
    );
  }
  return diagnosticNode(label, "available", null, value, null, null, []);
}

function diagnosticNode(
  label: string,
  state: string,
  expected: unknown,
  observed: unknown,
  reason: string | null,
  anchor: unknown,
  children: readonly InspectionJson[],
): InspectionJson {
  return closeJson({
    label,
    state,
    expected: expected === undefined ? null : expected,
    observed: observed === undefined ? null : observed,
    reason,
    anchor: anchor === undefined ? null : anchor,
    children,
  });
}

function policyExpected(policy: unknown): unknown | null {
  if (!isRecord(policy) || !isRecord(policy.condition) || policy.condition.state !== "available") return null;
  return policy.condition.value ?? null;
}

function projectMatcher(
  entry: AssertionEntry,
  agentTurns: InspectionAgentTurnsRead,
  projection: "full" | "compact",
  lazyRows: boolean,
): unknown {
  const evaluation = entry.evaluation;
  if (evaluation.kind === "ordinary")
    return closeJson({
      state: "ordinary" as const,
      sourceState: null,
      comparator: null,
      sourceLedger: evaluation.receipt ?? null,
      receipt: evaluation.receipt ?? null,
      result: null,
      targets: [],
      debugger: null,
      sandboxCommandJoin: { state: "unavailable" as const, reason: "not-recorded" as const },
    });
  const artifact = evaluation.artifact;
  const comparator = artifact.kind === "collection-filter" ? (artifact.query ?? null) : (artifact.querySteps ?? null);
  return {
    state: "available" as const,
    sourceState: artifact.sourceSnapshot.collectionAtCut,
    comparator,
    sourceLedger: { sourceSnapshot: artifact.sourceSnapshot, receipt: artifact.receipt },
    receipt: artifact.receipt,
    result: artifact.kind === "ordered-sequence" ? artifact.result : null,
    debugger: projectMatcherDebugger(entry as MatcherAssertionEntry, agentTurns, projection, lazyRows),
    targets: artifact.retainedRows.map((row) => ({
      state: row.result,
      anchor:
        row.locator.kind === "tool-occurrence"
          ? { kind: "tool-occurrence" as const, toolOccurrenceId: row.locator.toolOccurrenceId }
          : { kind: "event" as const, eventId: row.locator.eventId },
      difference: row.difference ?? null,
    })),
    sandboxCommandJoin: { state: "unavailable" as const, reason: "not-recorded" as const },
  };
}

type MatcherConversationTarget =
  | Readonly<{
      readonly state: "exact";
      readonly turnId: string;
      readonly eventId: string;
      readonly anchor: string;
    }>
  | Readonly<{
      readonly state: "unavailable";
      readonly reason: "historical-not-recorded" | "source-unavailable" | "ambiguous";
    }>;

type MatcherSourceLocator =
  | Readonly<{ readonly kind: "tool-occurrence"; readonly toolOccurrenceId: string }>
  | Readonly<{ readonly kind: "event"; readonly eventId: string }>;

type MatcherFilterRowSubject =
  | { readonly kind: "tool"; readonly tool: string; readonly command: InspectionToolCommandPreview }
  | { readonly kind: "event" | "legacy-source-row" };

type MatcherFilterRow = MatcherFilterRowSubject & {
  readonly rowId: string;
  readonly number: string;
  readonly phase: "at-evaluation" | "outside-evaluation-snapshot" | "historical";
  readonly summary: string;
  readonly detail: InspectionJson;
  readonly locator: MatcherSourceLocator | undefined;
  readonly evaluation: Readonly<{
    readonly result:
      | "matched"
      | "mismatched"
      | "unavailable"
      | "not-evaluated"
      | "not-retained"
      | "outside-snapshot"
      | "legacy";
    readonly difference: InspectionJson | undefined;
  }>;
  readonly conversationTarget: MatcherConversationTarget;
};

function factValue(value: null | boolean | number | string): InspectionJson {
  return closeJson({ kind: "value" as const, value });
}

function factFields(fields: readonly { readonly label: string; readonly value: InspectionJson }[]): InspectionJson {
  return closeJson({
    kind: "fields" as const,
    fields,
  });
}

function closeRecordedAssertionFact(value: RecordedAssertionFactValue): InspectionJson {
  switch (value.kind) {
    case "unavailable":
      return closeJson({ kind: value.kind, reason: value.reason });
    case "value":
      return closeJson({ kind: value.kind, value: value.value });
    case "text":
      return closeJson({ kind: value.kind, text: value.text });
    case "list":
      return closeJson({
        kind: value.kind,
        items: value.items.map(closeRecordedAssertionFact),
      });
    case "fields":
      return closeJson({
        kind: value.kind,
        fields: value.fields.map((field) => ({
          label: field.label,
          value: closeRecordedAssertionFact(field.value),
        })),
      });
  }
}

function sourceLimitationFact(limitation: SourceReceiptLimitation): InspectionJson {
  function limitationFields() {
    if ("stage" in limitation) return [{ label: "stage", value: factValue(limitation.stage) }];
    if ("omittedAtLeast" in limitation)
      return [{ label: "omittedAtLeast", value: factValue(limitation.omittedAtLeast) }];
    return [{ label: "replacementOrOmittedCount", value: factValue(limitation.replacementOrOmittedCount) }];
  }
  return factFields([
    { label: "code", value: factValue(limitation.code) },
    { label: "target", value: factValue(limitation.target) },
    ...limitationFields(),
  ]);
}

function matcherSubject(entry: MatcherAssertionEntry): "tool" | "event" | "source-row" {
  if (entry.criterion.state === "available") {
    const criterion = entry.criterion.value;
    if (criterion.kind === "builtin" && criterion.id === "occurrence" && isRecord(criterion.data)) {
      const occurrence = criterion.data.occurrence;
      if (occurrence === "tool" || occurrence === "event") return occurrence;
      if (occurrence === "skill") return "event";
    }
  }
  if (entry.evaluation.kind === "matcher-current") {
    const artifact = entry.evaluation.artifact;
    function firstLocator() {
      if (artifact.kind === "collection-filter") return artifact.retainedRows[0]?.locator;
      if (artifact.result.state === "matched") return artifact.result.witnessPath[0]?.locator;
      if (artifact.result.state === "mismatched")
        return artifact.result.failureFrontier.longestPossiblePrefix[0]?.locator;
      return artifact.retainedRows[0]?.locator;
    }
    const locator = firstLocator();
    if (locator?.kind === "tool-occurrence") return "tool";
    if (locator?.kind === "event") return "event";
  }
  return "source-row";
}

function exactMatcherTarget(row: ObservedEventLedgerRow, anchor: string): MatcherConversationTarget {
  return {
    state: "exact" as const,
    turnId: row.turnId,
    eventId: row.eventId,
    anchor,
  };
}

function sourceUnavailableCollection(
  reason: "historical-not-recorded" | "source-unavailable" | "ambiguous",
): InspectionJson {
  return closeJson({
    state: "unavailable" as const,
    reason,
    rows: [],
    limitations: [],
  });
}

function currentSourceCollection(
  state: "complete" | "partial",
  rows: readonly MatcherFilterRow[],
  limitations: readonly SourceReceiptLimitation[],
  lazyRows: boolean,
) {
  const projectRow = ({ locator, evaluation, ...row }: MatcherFilterRow) =>
    closeJson({
      ...row,
      ...(locator === undefined ? {} : { locator }),
      evaluation: {
        result: evaluation.result,
        ...(evaluation.difference === undefined ? {} : { difference: evaluation.difference }),
      },
    });
  return {
    state,
    rows:
      lazyRows && rows.length > 0
        ? new AssertionRows(rows.length, (index) => projectRow(rows[index]!))
        : rows.map(projectRow),
    limitations: limitations.map(sourceLimitationFact),
  };
}

function matcherLocatorKey(locator: MatcherSourceLocator): string {
  return locator.kind === "tool-occurrence" ? `tool:${locator.toolOccurrenceId}` : `event:${locator.eventId}`;
}

function closeMatcherLocator(
  locator: RecordedMatcherQueryArtifact["retainedRows"][number]["locator"],
): MatcherSourceLocator {
  return locator.kind === "tool-occurrence"
    ? { kind: locator.kind, toolOccurrenceId: locator.toolOccurrenceId }
    : { kind: locator.kind, eventId: locator.eventId };
}

function eventSummary(row: ObservedEventLedgerRow): string {
  const event = row.event;
  switch (event.kind) {
    case "message":
      return `${event.role}: ${event.text}`;
    case "tool-start":
      return `${event.tool} started`;
    case "tool-finish":
      return `tool ${event.outcome}`;
    case "thinking-summary":
    case "compaction":
    case "context-injection":
      return event.summary;
    case "subagent":
      return `${event.label} ${event.state}`;
    case "input-request":
      return `${event.state}: ${event.promptSummary}`;
    case "skill-load":
    case "conversation-error":
      return `${event.code}: ${event.summary}`;
  }
}

function eventDetail(row: ObservedEventLedgerRow): InspectionJson {
  const event = row.event;
  const common = [
    { label: "type", value: factValue(event.kind) },
    { label: "turn", value: factValue(row.turnId) },
    { label: "sessionSequence", value: factValue(row.sessionSequence) },
  ];
  switch (event.kind) {
    case "message":
      return factFields([
        ...common,
        { label: "role", value: factValue(event.role) },
        { label: "text", value: factValue(event.text) },
      ]);
    case "tool-start":
      return factFields([
        ...common,
        { label: "name", value: factValue(event.tool) },
        { label: "input", value: factValue(event.inputSummary) },
        { label: "toolOccurrenceId", value: factValue(event.toolOccurrenceId) },
      ]);
    case "tool-finish":
      return factFields([
        ...common,
        { label: "status", value: factValue(event.outcome) },
        { label: "output", value: factValue(event.outputSummary) },
        {
          label: "relation",
          value: factValue(
            event.occurrence.state === "exact" ? event.occurrence.toolOccurrenceId : event.occurrence.reason,
          ),
        },
      ]);
    case "thinking-summary":
    case "compaction":
    case "context-injection":
      return factFields([...common, { label: "summary", value: factValue(event.summary) }]);
    case "subagent":
      return factFields([
        ...common,
        { label: "name", value: factValue(event.label) },
        { label: "state", value: factValue(event.state) },
        { label: "summary", value: factValue(event.summary) },
      ]);
    case "input-request":
      return factFields([
        ...common,
        { label: "state", value: factValue(event.state) },
        { label: "prompt", value: factValue(event.promptSummary) },
        { label: "response", value: factValue(event.responseSummary) },
      ]);
    case "skill-load":
    case "conversation-error":
      return factFields([
        ...common,
        { label: "code", value: factValue(event.code) },
        { label: "summary", value: factValue(event.summary) },
      ]);
  }
}

function toolDetail(
  occurrence: ObservedToolOccurrenceLedgerRow,
  eventsById: ReadonlyMap<string, ObservedEventLedgerRow>,
):
  | Readonly<{
      readonly subject: Extract<MatcherFilterRowSubject, { readonly kind: "tool" }>;
      readonly summary: string;
      readonly detail: InspectionJson;
      readonly target: MatcherConversationTarget;
    }>
  | undefined {
  const start = eventsById.get(occurrence.startEventId);
  if (start?.event.kind !== "tool-start") return undefined;
  const event = start.event;
  const finish = occurrence.finish === undefined ? undefined : eventsById.get(occurrence.finish.eventId);
  const command = toolCommandPreview(event.command, event.toolOccurrenceId);
  return {
    subject: { kind: "tool", tool: event.tool, command },
    // A usable logical command reads as its argv; every other tool call reads as its tool name.
    summary: command.kind === "command" && command.state === "available" ? command.argv.preview : event.tool,
    get detail() {
      return factFields([
        { label: "name", value: factValue(event.tool) },
        { label: "command", value: factValue(toolCommandText(command)) },
        { label: "input", value: factValue(event.inputSummary) },
        { label: "status", value: factValue(finish?.event.kind === "tool-finish" ? finish.event.outcome : "pending") },
        { label: "output", value: factValue(finish?.event.kind === "tool-finish" ? finish.event.outputSummary : null) },
        { label: "homeTurn", value: factValue(occurrence.homeTurnId) },
        { label: "finishTurn", value: factValue(occurrence.finish?.turnId ?? null) },
      ]);
    },
    target: exactMatcherTarget(start, `tool:${occurrence.toolOccurrenceId}`),
  };
}

function snapshotOwnsEvent(snapshot: RecordedMatcherSourceSnapshot, row: ObservedEventLedgerRow): boolean {
  if (snapshot.scope === "turn") {
    return row.sessionId === snapshot.sessionId && row.turnId === snapshot.turnId;
  }
  if (snapshot.scope === "session") return row.sessionId === snapshot.sessionId;
  return true;
}

function snapshotOwnsOccurrence(
  snapshot: RecordedMatcherSourceSnapshot,
  row: ObservedToolOccurrenceLedgerRow,
): boolean {
  if (snapshot.scope === "turn") {
    return row.sessionId === snapshot.sessionId && row.homeTurnId === snapshot.turnId;
  }
  if (snapshot.scope === "session") return row.sessionId === snapshot.sessionId;
  return true;
}

function snapshotContainsEvent(snapshot: RecordedMatcherSourceSnapshot, row: ObservedEventLedgerRow): boolean {
  if (snapshot.scope === "turn" || snapshot.scope === "session") {
    return snapshotOwnsEvent(snapshot, row) && row.sessionSequence <= snapshot.throughSessionSequence;
  }
  const cut = snapshot.sessions.find((session) => session.sessionId === row.sessionId);
  return cut !== undefined && row.sessionSequence <= cut.throughSessionSequence;
}

function snapshotContainsOccurrence(
  snapshot: RecordedMatcherSourceSnapshot,
  row: ObservedToolOccurrenceLedgerRow,
): boolean {
  if (snapshot.scope === "turn" || snapshot.scope === "session") {
    return snapshotOwnsOccurrence(snapshot, row) && row.startSessionSequence <= snapshot.throughSessionSequence;
  }
  const cut = snapshot.sessions.find((session) => session.sessionId === row.sessionId);
  return cut !== undefined && row.startSessionSequence <= cut.throughSessionSequence;
}

function currentMatcherRows(
  input: Readonly<{
    readonly subject: "tool" | "event";
    readonly events: readonly ObservedEventLedgerRow[];
    readonly occurrences: readonly ObservedToolOccurrenceLedgerRow[];
    readonly snapshot: RecordedMatcherSourceSnapshot;
    readonly overlays: ReadonlyMap<
      string,
      Readonly<{
        readonly result: "matched" | "mismatched" | "unavailable" | "not-evaluated";
        readonly difference: InspectionJson | undefined;
      }>
    >;
    readonly examined: number;
  }>,
): Readonly<{
  readonly final: readonly MatcherFilterRow[];
  readonly atEvaluation: readonly MatcherFilterRow[];
  readonly exact: boolean;
}> {
  const eventsById = new Map(input.events.map((row) => [row.eventId, row] as const));
  let exact = true;
  const sourceRows =
    input.subject === "event"
      ? input.events
          .filter(
            (row) =>
              snapshotOwnsEvent(input.snapshot, row) &&
              (row.event.kind === "message" || row.event.kind === "tool-start" || row.event.kind === "tool-finish"),
          )
          .map((row) => ({
            subject: { kind: "event" as const },
            locator: { kind: "event" as const, eventId: row.eventId },
            inSnapshot: snapshotContainsEvent(input.snapshot, row),
            summary: eventSummary(row),
            get detail() {
              return eventDetail(row);
            },
            target: exactMatcherTarget(row, `event:${row.eventId}`),
          }))
      : input.occurrences.flatMap((row) => {
          if (!snapshotOwnsOccurrence(input.snapshot, row)) return [];
          const material = toolDetail(row, eventsById);
          if (material === undefined) {
            exact = false;
            return [];
          }
          return [
            {
              subject: material.subject,
              locator: {
                kind: "tool-occurrence" as const,
                toolOccurrenceId: row.toolOccurrenceId,
              },
              inSnapshot: snapshotContainsOccurrence(input.snapshot, row),
              summary: material.summary,
              get detail() {
                return material.detail;
              },
              target: material.target,
            },
          ];
        });
  let evaluatedOrdinal = 0;
  const final = sourceRows.map((row, index): MatcherFilterRow => {
    const overlay = input.overlays.get(matcherLocatorKey(row.locator));
    if (row.inSnapshot) evaluatedOrdinal += 1;
    function rowEvaluation() {
      if (!row.inSnapshot)
        return {
          result: "outside-snapshot" as const,
          difference: undefined,
        };
      if (overlay === undefined)
        return {
          result: evaluatedOrdinal <= input.examined ? ("not-retained" as const) : ("not-evaluated" as const),
          difference: undefined,
        };
      return {
        result: overlay.result,
        difference: overlay.difference,
      };
    }
    return {
      ...row.subject,
      rowId: matcherLocatorKey(row.locator),
      number: String(index + 1),
      phase: row.inSnapshot ? ("at-evaluation" as const) : ("outside-evaluation-snapshot" as const),
      summary: row.summary,
      get detail() {
        return row.detail;
      },
      locator: row.locator,
      evaluation: rowEvaluation(),
      conversationTarget: row.target,
    };
  });
  return {
    final: final,
    atEvaluation: final.filter((row) => row.phase === "at-evaluation"),
    exact,
  };
}

function retainedOverlay(artifact: RecordedMatcherQueryArtifact): ReadonlyMap<
  string,
  Readonly<{
    readonly result: "matched" | "mismatched" | "unavailable" | "not-evaluated";
    readonly difference: InspectionJson | undefined;
  }>
> {
  return new Map(
    artifact.retainedRows.map(
      (row) =>
        [
          matcherLocatorKey(closeMatcherLocator(row.locator)),
          {
            result: row.result,
            difference: row.difference === undefined ? undefined : closeRecordedAssertionFact(row.difference),
          },
        ] as const,
    ),
  );
}

function orderSteps(
  artifact: RecordedMatcherQueryArtifact,
  rowsByLocator: ReadonlyMap<string, MatcherFilterRow>,
): readonly InspectionJson[] {
  if (artifact.kind !== "ordered-sequence") return [];
  function definitePath(artifact: Extract<RecordedMatcherQueryArtifact, { readonly kind: "ordered-sequence" }>) {
    if (artifact.result.state === "matched") return artifact.result.witnessPath;
    if (artifact.result.state === "mismatched") return artifact.result.failureFrontier.longestDefinitePrefix;
    return [];
  }
  const definite = definitePath(artifact);
  const possible = artifact.result.state === "mismatched" ? artifact.result.failureFrontier.longestPossiblePrefix : [];
  const nodes = new Map([...possible, ...definite].map((node) => [node.step, node] as const));
  const blocked =
    artifact.result.state === "mismatched" ? artifact.result.failureFrontier.firstBlockingStep : undefined;
  return artifact.querySteps.map((query) => {
    const node = nodes.get(query.step);
    const sourceRow =
      node === undefined ? undefined : rowsByLocator.get(matcherLocatorKey(closeMatcherLocator(node.locator)));
    function stepState() {
      if (query.step <= definite.length) return "matched" as const;
      if (query.step <= possible.length) return "possible" as const;
      return query.step === blocked ? ("blocked" as const) : ("not-reached" as const);
    }
    return closeJson({
      step: query.step,
      summary: closeRecordedAssertionFact(query.summary),
      state: stepState(),
      ...(sourceRow === undefined
        ? {}
        : {
            sourceRow: sourceRow.rowId,
            conversationTarget: sourceRow.conversationTarget,
          }),
    });
  });
}

function projectMatcherDebugger(
  entry: MatcherAssertionEntry,
  agentTurns: InspectionAgentTurnsRead,
  projection: "full" | "compact",
  lazyRows: boolean,
): unknown {
  const subject = matcherSubject(entry);
  const artifact = entry.evaluation.artifact;
  const query =
    artifact.kind === "collection-filter"
      ? {
          kind: artifact.kind,
          summary: closeRecordedAssertionFact(artifact.query.summary),
        }
      : {
          kind: artifact.kind,
          summaries: artifact.querySteps.map((step) => closeRecordedAssertionFact(step.summary)),
        };
  const unavailableCurrent = (reason: "source-unavailable" | "ambiguous"): InspectionJson =>
    closeJson({
      state: "current" as const,
      subject: subject === "source-row" ? ("event" as const) : subject,
      query,
      receipt: artifact.receipt,
      source: {
        final: sourceUnavailableCollection(reason),
        atEvaluation: sourceUnavailableCollection(reason),
      },
      identityRelation: { state: "unavailable" as const, reason },
      overlayRetention: "unavailable" as const,
      steps: [],
    });
  if (
    subject === "source-row" ||
    agentTurns.state !== "available" ||
    agentTurns.value.state !== "current" ||
    artifact.sourceSnapshot.source.family !== "niceeval.agent-turns"
  )
    return unavailableCurrent("source-unavailable");

  const projected = agentTurns.observed ?? projectObservedSourceEvents(agentTurns.value.segments);
  if (projected.state === "invalid") return unavailableCurrent("ambiguous");
  const overlays = retainedOverlay(artifact);
  const examined =
    artifact.kind === "collection-filter"
      ? artifact.receipt.examined
      : (artifact.receipt.stepReceipts[0]?.comparisons ?? 0);
  const rows = currentMatcherRows({
    subject,
    events: projected.events,
    occurrences: projected.toolOccurrences,
    snapshot: artifact.sourceSnapshot,
    overlays,
    examined,
  });
  const rowsByLocator = new Map(rows.atEvaluation.map((row) => [row.rowId, row] as const));
  const exactRetainedIdentity = artifact.retainedRows.every((row) => row.locator.relation.state === "exact");
  const retainedInsideCut =
    overlays.size === artifact.retainedRows.length && [...overlays.keys()].every((key) => rowsByLocator.has(key));
  const sourcePositions = new Map<
    string,
    Readonly<{
      readonly sessionId: string;
      readonly sessionSequence: number;
    }>
  >(
    subject === "event"
      ? projected.events.map(
          (row) =>
            [
              matcherLocatorKey({ kind: "event", eventId: row.eventId }),
              { sessionId: row.sessionId, sessionSequence: row.sessionSequence },
            ] as const,
        )
      : projected.toolOccurrences.map(
          (row) =>
            [
              matcherLocatorKey({
                kind: "tool-occurrence",
                toolOccurrenceId: row.toolOccurrenceId,
              }),
              {
                sessionId: row.sessionId,
                sessionSequence: row.startSessionSequence,
              },
            ] as const,
        ),
  );
  function retainedOrderNodes() {
    if (artifact.kind !== "ordered-sequence" || artifact.result.state === "unavailable") return [];
    if (artifact.result.state === "matched") return artifact.result.witnessPath;
    return [
      ...artifact.result.failureFrontier.longestDefinitePrefix,
      ...artifact.result.failureFrontier.longestPossiblePrefix,
    ];
  }
  const orderNodes = retainedOrderNodes();
  const pathsInsideCut = orderNodes.every((node) => {
    if (node.locator.relation.state !== "exact") return false;
    const key = matcherLocatorKey(closeMatcherLocator(node.locator));
    const actual = sourcePositions.get(key);
    return (
      actual !== undefined &&
      actual.sessionId === node.sessionId &&
      actual.sessionSequence === node.sessionSequence &&
      rowsByLocator.has(key)
    );
  });
  const receiptCountMatches =
    artifact.kind === "collection-filter"
      ? artifact.receipt.knownTotal === rows.atEvaluation.length
      : artifact.receipt.sourceRows === rows.atEvaluation.length;
  if (!rows.exact || !exactRetainedIdentity || !retainedInsideCut || !pathsInsideCut || !receiptCountMatches)
    return unavailableCurrent("ambiguous");

  const sourceState =
    agentTurns.value.collection.state === "complete" && artifact.sourceSnapshot.collectionAtCut === "complete"
      ? ("complete" as const)
      : ("partial" as const);
  const final = currentSourceCollection(
    agentTurns.value.collection.state,
    projection === "compact" ? [] : rows.final,
    agentTurns.value.collection.limitations,
    lazyRows,
  );
  const atEvaluation = currentSourceCollection(
    sourceState,
    projection === "compact" ? [] : rows.atEvaluation,
    agentTurns.value.collection.limitations,
    lazyRows,
  );
  const retainedCount = overlays.size;
  const overlayRetention =
    retainedCount >= Math.min(examined, rows.atEvaluation.length) ? ("complete" as const) : ("partial" as const);
  return {
    state: "current" as const,
    subject,
    query,
    receipt: artifact.receipt,
    source: { final, atEvaluation },
    identityRelation: { state: "exact" as const },
    overlayRetention,
    steps: orderSteps(artifact, rowsByLocator),
  };
}

function missingCheck(entryId: string, state: string): InspectionJson {
  return diagnosticNode(entryId, state, null, null, state === "not-archived" ? null : "not-recorded", null, []);
}

function missingMatcher(state: string): InspectionJson {
  return closeJson({
    state: "missing" as const,
    sourceState: state,
    comparator: null,
    sourceLedger: null,
    receipt: null,
    result: null,
    targets: [],
    debugger: null,
    sandboxCommandJoin: {
      state: "unavailable" as const,
      reason: state === "not-archived" ? ("not-archived" as const) : ("not-recorded" as const),
    },
  });
}

/**
 * The Inspection source is already a validated sealed reader. This verifies
 * its pagination and byte accounting without depending on a Node hash API, so
 * the same selector can run in the browser SQLite worker.
 */
function readSealedBytes(source: InspectionFactSource, metadata: PersistedContentMetadata): Uint8Array {
  const bytes = new Uint8Array(metadata.byteLength);
  const digest = new InspectionSha256();
  let offset = 0;
  let afterOrdinal = -1;
  let expectedOrdinal = 0;
  let observedChunks = 0;
  while (true) {
    const page = source.readContentPage(metadata.contentId, afterOrdinal, CONTENT_PAGE_SIZE);
    if (
      page.contentId !== metadata.contentId ||
      page.afterOrdinal !== afterOrdinal ||
      (page.chunks.length === 0 && page.nextOrdinal !== null)
    )
      throw new Error("Assertion content page is invalid");
    for (const chunk of page.chunks) {
      if (chunk.ordinal !== expectedOrdinal || offset + chunk.bytes.byteLength > bytes.byteLength) {
        throw new Error("Assertion content chunk sequence is invalid");
      }
      bytes.set(chunk.bytes, offset);
      digest.update(chunk.bytes);
      offset += chunk.bytes.byteLength;
      expectedOrdinal += 1;
      observedChunks += 1;
    }
    if (page.nextOrdinal === null) break;
    if (page.nextOrdinal !== expectedOrdinal - 1 || observedChunks > metadata.chunkCount) {
      throw new Error("Assertion content continuation is invalid");
    }
    afterOrdinal = page.nextOrdinal;
  }
  if (
    offset !== metadata.byteLength ||
    observedChunks !== metadata.chunkCount ||
    digest.digestHex() !== metadata.digest
  ) {
    throw new Error("Assertion content does not match its sealed metadata");
  }
  return bytes;
}

function closeJson(value: unknown): InspectionJson {
  const closed = closeInspectionJson(value);
  if (isInspectionCodecError(closed)) throw closed;
  return closed as InspectionJson;
}

function base64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]!;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    output += alphabet[first >> 2]!;
    output += alphabet[((first & 0b0000_0011) << 4) | (second === undefined ? 0 : second >> 4)]!;
    output +=
      second === undefined ? "=" : alphabet[((second & 0b0000_1111) << 2) | (third === undefined ? 0 : third >> 6)]!;
    output += third === undefined ? "=" : alphabet[third & 0b0011_1111]!;
  }
  return output;
}
