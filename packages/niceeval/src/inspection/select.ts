// @concord-file
// @concord-implements docs/feature/inspection/README.md
// @concord-implements docs/feature/inspection/use-case/inspection-check-completeness.md
// @concord-implements docs/feature/inspection/use-case/inspection-compare-quality-cost.md
// @concord-implements docs/feature/insight/README.md
import { assertionTitle } from "../assertions/record/title.ts";
import { assertionCursor } from "./assertion-page.ts";
import { showCommand } from "./addressing.ts";
import { inspectionLinks } from "./links.ts";
import { archivedAttemptOf, archivedGradingOf } from "./archived.ts";
import {
  archivedAttemptUsage,
  archivedGradingUsage,
  archivedSections,
  archivedTraceInput,
  NOT_ARCHIVED_DIFF,
  NOT_ARCHIVED_SOURCES,
} from "./archived-results.ts";
import { inspectRunPresentation } from "./experiment-presentation.ts";
import { normalizeExternalCause, type ExternalCause } from "../shared/external-cause.ts";
import { stoppedAssertion } from "./stop.ts";
import { projectAssertionMatrix, type MatrixInput } from "./assertion-matrix.ts";
import { projectPlannedAttempt, projectAttemptCore, projectRunCore, projectMember } from "./planned-attempt.ts";
import { projectLifecyclePhase } from "./lifecycle.ts";
import { readAttemptNotes, aggregateAttemptNotes } from "./notes.ts";
import { Data, Result, Schema } from "effect";
import { projectAttemptArtifact } from "./artifacts.ts";
import { projectInput, type FrozenProjectInput } from "./project-input.ts";
import { omitUndefined } from "../shared/omit-undefined.ts";
import { compareEvals, dropGate } from "./compare-evals.ts";
import { aggregateProjectPositions, selectInspectionProject } from "./project.ts";
import { InspectionProjectResultSchema } from "./project-result.ts";
import { projectArtifactsListing } from "./artifact-list.ts";
import { combineTotalUsageCosts, summarizeJudgeUsage } from "../o11y/judge-usage-projection.ts";
import { pageTotalUsageCosts } from "../o11y/cost-gaps.ts";

import { encodeAttemptLocator, encodeGradedLocator } from "../attempt-locator.ts";
import { attemptGradingFacts, baseGradingOf } from "./gradings.ts";
import { attemptFailedGates, attemptVerdictCauses, summarizeAttempt } from "./verdict.ts";
import { GradingIdSchema } from "../record/codec/identifiers.ts";
export { assertionScore } from "./verdict.ts";
import type { AssertionCoverage, AssertionLimitation } from "../assertions/record/model.ts";
import { NiceEvalCurrentRecordAttachments, NiceEvalRecordAttachments } from "../record/family/current.ts";
import { compareCanonicalIdentity } from "../record/model/identifiers.ts";
import { isSuperseded, latestPlans, listRecordedPlans, loadRecordedPlans, positionKey } from "./run-selection.ts";
import type { RunSummary } from "../run/index.ts";
import { decodeBase64UrlUtf8, encodeBase64UrlUtf8, InspectionSha256, utf8ByteLength } from "./bytes.ts";
import {
  closeInspectionJson,
  isInspectionCodecError,
  type InspectionCodecError,
  type InspectionDocument,
  type InspectionJson,
  type InspectionOperation,
  type InspectionOperationId,
  type InspectionSourceProvenance,
} from "./codec.ts";
import {
  INSPECTION_ATTEMPT_PAGE_SIZE,
  INSPECTION_RESULT_PAGE_BYTES,
  INSPECTION_EXPERIMENT_PAGE_BYTES,
  INSPECTION_USAGE_CALL_PAGE_SIZE,
  INSPECTION_USAGE_CALL_PAGE_BYTES,
  INSPECTION_USAGE_GROUP_PAGE_SIZE,
} from "./limits.ts";
import {
  projectAttemptAssertionDetail,
  projectArchivedAssertion,
  projectAttemptAssertionList,
  projectAttemptAssertionImage,
  projectAssertionContentDetail,
} from "./assertions.ts";
import { collectionPage, numberedCollectionPage } from "./collection-page.ts";
import { InspectionRepricingResultSchema, type InspectionRepricingResult } from "./repricing.ts";
import { projectAttemptRepricing } from "./trace.ts";
import { inspectionByteContinuation, inspectionByteOffset, readInspectionByteContinuation } from "./continuation.ts";
import {
  InspectionUnsupportedFormatError,
  attemptAttachment,
  loadInspectionRunResource,
  loadSelectedInspectionRuns,
  readInspectionAssertions,
  InspectionGradingNotFoundError,
  resolveInspectionAttempt,
  resolveInspectionMemberAttempt,
  resolveInspectionPosition,
  resolveInspectionResourceMemberAttempt,
  runAttachment,
  type DecodedInspectionAttachment,
  type LoadedInspectionRun,
  type LoadedInspectionRunResource,
  type ResolvedInspectionAttempt,
} from "./facts.ts";
import { projectPlannedAttemptMetrics, selectInspectionOverview } from "./overview.ts";
import type { InspectionFactSource } from "./source.ts";
import { projectAttemptSources } from "./sources.ts";
import { projectAttemptDiff } from "./diff.ts";
import { toolOccurrenceForCommandEvidence } from "./tool-command.ts";
import {
  combineInspectionUsageTotals,
  projectAttemptTiming,
  projectAttemptDiagnostics,
  projectDiagnosticDetail,
  projectTraceTurnDetail,
  projectToolCommandEvidence,
  readInspectionAgentTurns,
  readAssertionAgentTurns,
  readCurrentAttachment,
  projectAttemptTrace,
  projectAttemptTraceDetail,
  projectAttemptUsage,
  projectGradingUsage,
  unavailableInspectionUsageTotals,
  type AttemptTraceAttachments,
} from "./trace.ts";
import {
  InspectionAttemptDiffResultSchema,
  InspectionAttemptResultSchema,
  InspectionAttemptTimingResultSchema,
  InspectionTraceDetailResultSchema,
  InspectionTraceResultSchema,
  InspectionAttemptUsageResultSchema,
  InspectionExperimentResultSchema,
  InspectionOverviewResultSchema,
  InspectionRunResultSchema,
  InspectionRunValueSchema,
  InspectionSourcesResultSchema,
  type InspectionAttemptResult,
  type InspectionResultMetadata,
  type InspectionRunResult,
  type InspectionRunValue,
} from "./results.ts";
import {
  decodeInspectionDocument,
  inspectionProtocolRegistry,
  narrowInspectionSuccess,
  type InspectionOperationDocument,
  type InspectionOperationFor,
  type InspectionSuccessDocument,
  type InspectionSuccessDocumentFor,
} from "./protocol.ts";
import { RecordIntegrityFailure } from "../record/reader/errors.ts";
import {
  InspectionExecutionTraceError,
  projectExecutionTraceDetail,
  projectExecutionTraceOutline,
} from "./execution-traces.ts";
import { projectExecutionTraceKeys } from "./execution-trace-keys.ts";

type InspectionOperationDetail =
  | { readonly kind: "none" }
  | { readonly kind: "deadline"; readonly correction: `niceeval show ${string}` | "upgrade-or-report" }
  | { readonly kind: "identity"; readonly identity: { readonly runId: string } }
  | { readonly kind: "cause"; readonly cause: InspectionExecutionTraceError | ExternalCause };

export type InspectionOperationFailure = {
  readonly [Code in InspectionOperationError["code"]]: { readonly _tag: Code };
}[InspectionOperationError["code"]];

/** Typed browser-neutral failure from one fixed Inspection operation. */
export class InspectionOperationError extends Data.TaggedError("InspectionOperationError")<{
  readonly code:
    | "unsupported-format"
    | "inspection-request-invalid"
    | "inspection-selection-missing"
    | "inspection-record-integrity-failure"
    | "inspection-operation-failed"
    | "inspection-read-deadline-exceeded"
    | "inspection-result-invalid"
    | "evidence-budget-exceeded"
    | "restart-required"
    | "current-target-unavailable";
  readonly operation: InspectionOperationId;
  readonly reason: string;
  readonly failure: InspectionOperationFailure;
}> {
  readonly detail: InspectionOperationDetail;
  constructor(
    input: {
      readonly code: InspectionOperationError["code"];
      readonly operation: InspectionOperationId;
      readonly reason: string;
    },
    detail: InspectionOperationDetail = { kind: "none" },
  ) {
    super({ ...input, failure: { _tag: input.code } });
    this.detail = detail;
  }

  get correction(): `niceeval show ${string}` | "upgrade-or-report" | undefined {
    return this.detail.kind === "deadline" ? this.detail.correction : undefined;
  }

  get identity(): { readonly runId: string } | undefined {
    return this.detail.kind === "identity" ? this.detail.identity : undefined;
  }

  override get cause(): InspectionExecutionTraceError | ExternalCause | undefined {
    return this.detail.kind === "cause" ? this.detail.cause : undefined;
  }
}

const ATTACHMENT_CONTENT_METADATA_LIMIT = 64;

/** Pure fixed-operation selector shared by Node CLI and browser View adapters. */
export function selectInspectionOperation<Kind extends InspectionOperationId>(
  facts: InspectionFactSource,
  operation: InspectionOperationFor<Kind>,
): InspectionSuccessDocumentFor<Kind>;
// @concord-code
// @concord-implements docs/feature/inspection/README.md
// @concord-implements docs/feature/inspection/use-case/inspection-check-completeness.md
// @concord-implements docs/feature/inspection/use-case/inspection-compare-quality-cost.md
export function selectInspectionOperation(
  facts: InspectionFactSource,
  operation: InspectionOperation,
): InspectionSuccessDocument {
  const read = () =>
    evaluateInspectionSuccess(operation.kind, () => {
      const document = selectOperation(facts, operation);
      return Object.assign({}, document, { links: inspectionLinks(operation, document) });
    });
  if (operation.kind === "experiment.get" || operation.kind === "project.get") {
    facts.beginOperation?.();
    return read();
  }
  return operation.kind === "attempt.assertions" ? read() : withinReadDeadline(facts, operation, read);
}

/** Internal CLI explanation over the same selected facts and cutoff. */
// @concord-code
// @concord-implements docs/feature/inspection/README.md
// @concord-implements docs/feature/inspection/use-case/inspection-check-completeness.md
export function explainInspectionOperation(
  facts: InspectionFactSource,
  operation: InspectionOperation,
): InspectionDocument {
  return withinReadDeadline(facts, operation, () => {
    return evaluateInspectionOperation(operation.kind, () => explainOperation(facts, operation));
  });
}

function explainOperation(facts: InspectionFactSource, operation: InspectionOperation): unknown {
  if (operation.kind === "run.list") {
    return runsListExplanation(facts, operation);
  }
  if (operation.kind === "run.get") {
    const run = requireRunResource(facts, operation.kind, operation.runId);
    const supporting = supportingRunFacts(facts, run);
    return {
      ...runResourceBaseDocument(facts, operation.kind, run, supporting),
      outcome: "explanation" as const,
      factKinds: inspectionProtocolRegistry[operation.kind].factKinds,
    };
  }
  const loaded = loadForOperation(facts, operation);
  return {
    ...baseDocument(facts, operation.kind, loaded.selected, loaded.requestedRunIds, loaded.missingRunIds, []),
    outcome: "explanation" as const,
    factKinds: inspectionProtocolRegistry[operation.kind].factKinds,
  };
}

function withinReadDeadline<A>(facts: InspectionFactSource, operation: InspectionOperation, read: () => A): A {
  const started = Date.now();
  const deadlineMs = 30_000;
  const check = () => {
    const elapsedMs = Date.now() - started;
    if (elapsedMs < deadlineMs) return;
    const entryId = "entryId" in operation ? operation.entryId : operation.kind;
    const correction: `niceeval show ${string}` | "upgrade-or-report" =
      "locator" in operation
        ? showCommand({
            locator: operation.locator,
            ...("entryId" in operation
              ? { id: operation.entryId }
              : { aspect: operation.kind === "attempt.assertions" ? "assertions" : undefined }),
          })
        : "upgrade-or-report";
    throw new InspectionOperationError(
      {
        code: "inspection-read-deadline-exceeded",
        operation: operation.kind,
        reason: `Inspection read for ${entryId}: elapsed ${elapsedMs} ms exceeded deadline ${deadlineMs} ms.`,
      },
      { kind: "deadline", correction },
    );
  };
  let result: A;
  try {
    facts.beginOperation?.(started + deadlineMs);
    result = read();
  } catch (cause) {
    check();
    throw cause;
  }
  check();
  return result;
}

function currentSelection(source: InspectionFactSource, operation: InspectionOperationFor<"project.get">) {
  const input = requireCurrentProject(source, operation.experimentIds);
  const project = selectInspectionProject(input, operation.experimentIds, operation.includeHistory);
  const covered = project.plannedAttempts.filter((slot) => slot.state === "reuse");
  const ids = new Set<string>(covered.map((slot) => slot.sourceRunId));
  const latest = new Set(latestPlans(input.resources).map((run) => run.runId));
  const selected = input.runs.filter(({ run }) =>
    operation.includeHistory
      ? operation.experimentIds === undefined || operation.experimentIds.includes(run.experimentId)
      : ids.has(run.runId) && latest.has(run.runId),
  );
  const refs = operation.includeHistory ? locators(selected) : covered.map((slot) => slot.locator);
  return { selected, project, refs };
}

function overviewSelection(source: InspectionFactSource, operation: InspectionOperationFor<"overview.get">) {
  const requested = operation.runIds ?? [];
  return requested.length === 0
    ? { selected: loadRecordedPlans(source, undefined, operation.includeHistory), missing: [] as readonly string[] }
    : selectRuns(loadSelectedInspectionRuns(source, requested), requested);
}

// A local Experiment can have changed since its latest recorded plan.
// Use the Host assessment for changed positions, keeping a partial rerun partial.
function experimentResults(source: InspectionFactSource, ids: readonly string[], includeHistory = false) {
  const current = includeHistory ? undefined : projectInput(source);
  const matching = loadRecordedPlans(source, ids, includeHistory);
  const selected = current?.runs ?? loadReferencedOrigins(source, matching);
  if (current !== undefined) {
    const positions = new Set(
      matching.flatMap(({ run }) =>
        run.expectedSlots.map((slot) => positionKey(run.experimentId, slot.evalId, slot.attemptOrdinal)),
      ),
    );
    const assessments = current.assessments.filter((slot) =>
      positions.has(positionKey(slot.experimentId, slot.evalId, slot.attempt)),
    );
    if (assessments.length !== positions.size || assessments.some(isSuperseded)) {
      const overview = aggregateProjectPositions(current, new Set(ids), assessments, matching);
      // A position that could not be planned still belongs to the recorded plan.
      const unplanned = current.target.unplanned.filter((slot) =>
        positions.has(positionKey(slot.experimentId, slot.evalId, slot.attempt)),
      );
      const retained = new Set(
        [...assessments.filter((slot) => !isSuperseded(slot)), ...unplanned].map((slot) => slot.experimentId),
      );
      return { matching: matching.filter(({ run }) => retained.has(run.experimentId)), selected, overview };
    }
  }
  return { matching, selected, overview: selectInspectionOverview(matching, selected) };
}

function publishedLocators(cells: ReturnType<typeof selectInspectionOverview>["cells"]) {
  return cells.flatMap((cell) =>
    cell.members.flatMap(({ publication }) => (publication.state === "published" ? [publication.attemptLocator] : [])),
  );
}

function selectOperation(source: InspectionFactSource, operation: InspectionOperation): unknown {
  switch (operation.kind) {
    case "project.get": {
      const { selected, project, refs } = currentSelection(source, operation);
      return {
        ...resultMetadata(source, operation.kind, selected, [], [], refs),
        project: decodeRequiredResult(operation.kind, InspectionProjectResultSchema, project),
      };
    }
    case "overview.get": {
      const selection = overviewSelection(source, operation);
      const supporting = loadReferencedOrigins(source, selection.selected);
      const overview = selectInspectionOverview(selection.selected, supporting);
      return {
        ...resultMetadata(
          source,
          operation.kind,
          selection.selected,
          operation.runIds ?? [],
          selection.missing,
          publishedLocators(overview.cells),
        ),
        overview: decodeRequiredResult(operation.kind, InspectionOverviewResultSchema, overview),
      };
    }
    case "experiments.assertions": {
      const experimentIds = [...new Set(operation.experimentIds)].sort();
      const evalIdPrefix = operation.evalIdPrefix?.replace(/\/$/u, "");
      const page = inspectionPage(source, operation, [experimentIds, evalIdPrefix, operation.includeHistory ?? false]);
      const input: MatrixInput[] = [];
      const { matching, overview } = experimentResults(source, experimentIds, operation.includeHistory);
      for (const experimentId of experimentIds) {
        if (!overview.experiments.some((item) => item.experimentId === experimentId))
          throw selectionMissing(operation.kind, `Experiment ${experimentId} was not found`);
        for (const cell of overview.cells.filter(
          (item) =>
            item.experimentId === experimentId &&
            (evalIdPrefix === undefined || item.evalId === evalIdPrefix || item.evalId.startsWith(evalIdPrefix + "/")),
        )) {
          for (const member of cell.members) {
            const locator = member.publication.state === "published" ? member.publication.attemptLocator : null;
            const assertions =
              locator === null
                ? undefined
                : readInspectionAssertions(requireAttemptFromSource(source, operation.kind, locator));
            input.push({
              evalId: cell.evalId,
              column: {
                experimentId,
                attemptOrdinal: member.attemptOrdinal,
                locator,
                publication: member.publication,
                verdict: member.verdict,
                score: member.score,
              },
              assertions:
                assertions?.state === "available"
                  ? { state: "available", entries: assertions.value.entries }
                  : { state: assertions?.state ?? "not-recorded" },
            });
          }
        }
      }
      return {
        ...resultMetadata(
          source,
          operation.kind,
          matching,
          [],
          [],
          input.flatMap(({ column }) => (column.locator === null ? [] : [column.locator])),
        ),
        matrix: projectAssertionMatrix(experimentIds, input, page),
      };
    }
    case "experiment.get": {
      const page = inspectionPage(source, operation, [operation.experimentId, operation.includeHistory ?? false]);
      const { matching, selected, overview } = experimentResults(
        source,
        [operation.experimentId],
        operation.includeHistory,
      );
      const experiment = overview.experiments.find(({ experimentId }) => experimentId === operation.experimentId);
      if (experiment === undefined) {
        throw selectionMissing(operation.kind, `Experiment ${operation.experimentId} was not found`);
      }
      const experimentCells = overview.cells.filter(({ experimentId }) => experimentId === operation.experimentId);
      // An execution ran the application once, however many of its gradings are selected. Each grading paid its own Judge.
      const executions = new Map<string, Map<string, ResolvedInspectionAttempt>>();
      const plannedAttemptCount = experiment.denominator.expected;
      let recordedAttemptCount = 0;
      for (const cell of experimentCells) {
        for (const member of cell.members) {
          if (member.publication.state !== "published") continue;
          const resolved = resolveInspectionPosition(selected, member);
          if (resolved === undefined) continue;
          recordedAttemptCount++;
          const key = `${resolved.attempt.originRunId}\u0000${resolved.attempt.attemptId}`;
          const gradings = executions.get(key) ?? new Map<string, ResolvedInspectionAttempt>();
          executions.set(key, gradings.set(resolved.locator, resolved));
        }
      }
      const unresolvedAttemptCount = plannedAttemptCount - recordedAttemptCount;
      const orderedExecutions = [...executions.values()]
        .map((gradings) => {
          const [first, ...others] = [...gradings.values()].sort((left, right) =>
            left.locator.localeCompare(right.locator),
          );
          return { first: first!, others };
        })
        .sort(
          ({ first: left }, { first: right }) =>
            left.attempt.originRunId.localeCompare(right.attempt.originRunId) ||
            left.locator.localeCompare(right.locator),
        );
      const metadata = resultMetadata(
        source,
        operation.kind,
        matching,
        [],
        [],
        orderedExecutions.flatMap(({ first, others }) => [first, ...others].map(({ locator }) => locator)),
      );
      const allAttempts = orderedExecutions.map(({ first: resolved, others }) => {
        const otherGradings = others.map((other) => ({ locator: other.locator, ...gradingUsage(other) }));
        const { state, configuredModels, modelGroups, judgeUsage, totalCosts, totals } = attemptUsage(resolved);
        return {
          locator: resolved.locator,
          originRunId: resolved.attempt.originRunId,
          ...(otherGradings.length === 0
            ? {}
            : {
                otherGradings: otherGradings.map(({ locator, judgeUsage }) => ({
                  locator,
                  judgeUsage: summarizeJudgeUsage(judgeUsage),
                })),
              }),
          usage: {
            state,
            configuredModels,
            modelGroups,
            judgeUsage: summarizeJudgeUsage(judgeUsage),
            totalCosts:
              otherGradings.length === 0
                ? totalCosts
                : combineTotalUsageCosts([totalCosts, ...otherGradings.map((grading) => grading.totalCosts)]),
            totals,
          },
        };
      });
      const totalCosts = pageTotalUsageCosts(
        combineTotalUsageCosts(
          allAttempts.map(({ usage }) => usage.totalCosts),
          unresolvedAttemptCount > 0,
        ),
        page.index,
      );
      const costSummary = {
        scope: "latest-recorded-attempts" as const,
        totalCosts,
        coverage: {
          plannedAttemptCount,
          recordedAttemptCount,
          originAttemptCount: allAttempts.length,
          completeAttemptCount: allAttempts.filter(({ usage }) => usage.totalCosts.state === "complete").length,
          partialAttemptCount: allAttempts.filter(({ usage }) => usage.totalCosts.state === "partial").length,
          unavailableAttemptCount: allAttempts.filter(({ usage }) => usage.totalCosts.state === "unavailable").length,
          missingAttemptCount: unresolvedAttemptCount,
        },
      };
      if (
        page.offset > allAttempts.length ||
        (page.index > 0 &&
          page.offset === allAttempts.length &&
          totalCosts.gaps.every(({ models }) => models.length === 0))
      )
        return page.invalid();
      const aggregates = {
        experiment,
        cells: experimentCells,
        costSummary,
        notes: aggregateAttemptNotes(orderedExecutions.map(({ first }) => first)),
      };
      const usage = {
        totalAttemptCount: allAttempts.length,
        unresolvedAttemptCount,
      };
      const attemptSummaries = allAttempts
        .slice(page.offset, page.offset + INSPECTION_ATTEMPT_PAGE_SIZE)
        .map((attempt) => ({
          ...attempt,
          usage: { ...attempt.usage, totalCosts: pageTotalUsageCosts(attempt.usage.totalCosts, 0) },
        }));
      const { items, end } = collectionPage(
        attemptSummaries,
        0,
        INSPECTION_ATTEMPT_PAGE_SIZE,
        INSPECTION_EXPERIMENT_PAGE_BYTES -
          utf8ByteLength(JSON.stringify({ ...metadata, ...aggregates, ...usage })) -
          4096,
      );
      const nextAttemptOffset = page.offset + end;
      const omitted = allAttempts.length - nextAttemptOffset;
      return {
        ...metadata,
        experiment: decodeRequiredResult(operation.kind, InspectionExperimentResultSchema, {
          ...aggregates,
          modelUsage: {
            ...usage,
            attempts: items,
            omittedAttemptCount: omitted,
            ...(omitted > 0 || totalCosts.gaps.some(({ omittedModelCount }) => omittedModelCount > 0)
              ? { continuation: page.next(nextAttemptOffset, page.index + 1) }
              : {}),
          },
        }),
      };
    }
    case "run.list":
      return runsListDocument(source, operation);
    case "run.get": {
      const run = requireRunResource(source, operation.kind, operation.runId);
      const supporting = supportingRunFacts(source, run);
      return {
        ...runResourceMetadata(source, operation.kind, run, supporting),
        run: decodeRequiredResult(operation.kind, InspectionRunResultSchema, runDetail(supporting, run)),
      };
    }
    case "attempt.get": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        attempt: decodeRequiredResult(operation.kind, InspectionAttemptResultSchema, attemptDetail(source, resolved)),
      };
    }
    case "attempt.assertions": {
      const { resolved, input, agentTurns } = withinReadDeadline(source, operation, () => {
        const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
        const input = readInspectionAssertions(resolved);
        const readsAgentTurns =
          operation.projection !== "compact" && input.state === "available" && input.value.entries.length > 0;
        return {
          resolved,
          input,
          agentTurns: readsAgentTurns
            ? readInspectionAgentTurns(traceAttachments(resolved).agentTurns)
            : { state: "not-recorded" as const },
        };
      });
      const archived = archivedGradingOf(resolved)?.assertions.map(projectArchivedAssertion);
      const assertions =
        archived ??
        projectAttemptAssertionList(source, input, agentTurns, operation.projection ?? "full", (entryId, project) => {
          try {
            return withinReadDeadline(
              source,
              { kind: "attempt.assertion.detail", locator: operation.locator, entryId },
              project,
            );
          } catch (cause) {
            if (!(cause instanceof InspectionOperationError) || cause.code !== "inspection-read-deadline-exceeded") {
              throw cause;
            }
            return {
              entryId,
              failure: {
                code: cause.code,
                reason: cause.reason,
                correction: showCommand({ locator: operation.locator, id: entryId }),
              },
            };
          }
        });
      return {
        ...baseDocument(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        assertions,
      };
    }
    case "attempt.assertion.detail": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const projection = operation.projection ?? "full";
      const page = assertionCursor(
        operation.continuation,
        {
          source: source.kind,
          cutoff: source.cutoff().identity,
          origin: `${resolved.attempt.originRunId}:${resolved.attempt.attemptId}`,
          request: JSON.stringify([operation.locator, operation.entryId, projection]),
        },
        () => {
          throw new InspectionOperationError({
            code: "restart-required",
            operation: operation.kind,
            reason: "Assertion continuation changed; restart from the first page.",
          });
        },
      );
      const metadata = baseDocument(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]);
      const archived = archivedGradingOf(resolved);
      if (archived !== undefined) {
        const assertion = archived.assertions.find(({ entryId }) => entryId === operation.entryId);
        if (assertion === undefined)
          throw selectionMissing(operation.kind, `Assertion ${operation.entryId} was not found`);
        return { ...metadata, assertion: projectArchivedAssertion(assertion) };
      }
      const assertions = readInspectionAssertions(resolved);
      const assertion = projectAttemptAssertionDetail(
        source,
        assertions,
        () =>
          readAssertionAgentTurns(
            source.cutoff().identity,
            `${resolved.attempt.originRunId}:${resolved.attempt.attemptId}`,
            attemptAttachment(resolved, NiceEvalRecordAttachments.agentTurns.family),
          ),
        operation.entryId,
        projection,
        {
          ...page,
          fullFits: (assertion) => {
            const document = { ...metadata, assertion };
            if (utf8ByteLength(JSON.stringify(document)) > INSPECTION_RESULT_PAGE_BYTES) return false;
            const links = inspectionLinks(operation, document);
            return utf8ByteLength(JSON.stringify({ ...document, links })) < INSPECTION_RESULT_PAGE_BYTES;
          },
        },
      );
      if (assertion === undefined) {
        throw selectionMissing(operation.kind, `Assertion ${operation.entryId} was not found`);
      }
      return { ...metadata, assertion };
    }
    case "attempt.assertion.image": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const image = projectAttemptAssertionImage(
        source,
        readInspectionAssertions(resolved),
        operation.entryId,
        operation.imageId,
        operation.offset ?? 0,
        operation.limit ?? 256 * 1024,
      );
      if (image === undefined) throw selectionMissing(operation.kind, `Assertion ${operation.entryId} was not found`);
      return {
        ...baseDocument(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        image,
      };
    }
    case "attempt.trace": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        trace: decodeRequiredResult(
          operation.kind,
          InspectionTraceResultSchema,
          projectAttemptTrace(
            resolved.origin.source,
            traceAttachments(resolved),
            projectExecutionTraceOutline(source, resolved, {
              fromEventId: operation.fromEventId,
              traceId: operation.traceId,
              sourceId: operation.sourceId,
              actorId: operation.actorId,
              eventType: operation.eventType,
              outcome: operation.outcome,
              continuation: operation.continuation,
            }),
            {
              traceId: operation.traceId,
              sourceId: operation.sourceId,
              actorId: operation.actorId,
              eventType: operation.eventType,
              outcome: operation.outcome,
              continuation: operation.continuation,
            },
          ),
        ),
      };
    }
    case "attempt.trace.keys": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        ...projectExecutionTraceKeys(source, resolved, operation),
      };
    }
    case "attempt.trace.detail": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const selector =
        operation.selector.kind === "execution-evidence"
          ? {
              kind: operation.selector.kind,
              evidenceId: operation.selector.evidenceId,
              offset: operation.selector.offset ?? 0,
              limit: operation.selector.limit ?? 64 * 1024,
            }
          : operation.selector;
      const toolOccurrenceId =
        selector.kind === "execution-evidence" ? toolOccurrenceForCommandEvidence(selector.evidenceId) : undefined;
      let detail =
        selector.kind === "execution-evidence" && toolOccurrenceId !== undefined
          ? projectToolCommandEvidence(
              attemptAttachment(resolved, NiceEvalRecordAttachments.agentTurns.family),
              toolOccurrenceId,
              selector.evidenceId,
              selector.offset,
              selector.limit,
            )
          : selector.kind === "execution-evidence"
            ? (projectAssertionContentDetail(resolved.origin.source, readInspectionAssertions(resolved), selector) ??
              projectExecutionTraceDetail(resolved, selector))
            : selector.kind === "execution-event"
              ? projectExecutionTraceDetail(resolved, selector)
              : projectAttemptTraceDetail(resolved.origin.source, traceAttachments(resolved), selector);
      if (
        detail === undefined &&
        operation.selector.kind === "execution-event" &&
        operation.selector.eventId.startsWith("turn_")
      )
        detail = projectTraceTurnDetail(traceAttachments(resolved), operation.selector.eventId);
      if (detail === undefined && operation.selector.kind === "execution-event") {
        type ItemSelector = Extract<Parameters<typeof projectAttemptTraceDetail>[2], { readonly kind: "item" }>;
        detail = projectAttemptTraceDetail(resolved.origin.source, traceAttachments(resolved), {
          kind: "item",
          itemId: operation.selector.eventId as ItemSelector["itemId"],
        });
      }
      if (
        detail === undefined &&
        toolOccurrenceId === undefined &&
        (operation.selector.kind === "execution-event" || operation.selector.kind === "execution-evidence")
      ) {
        detail = projectDiagnosticDetail(
          traceAttachments(resolved).runnerDiagnostics,
          operation.selector.kind === "execution-event" ? operation.selector.eventId : operation.selector.evidenceId,
        );
      }
      if (detail === undefined) {
        throw selectionMissing(operation.kind, "Trace detail identity was not found");
      }
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        detail: decodeRequiredResult(operation.kind, InspectionTraceDetailResultSchema, detail),
      };
    }
    case "attempt.timing": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const binding = {
        source: source.kind,
        cutoff: source.cutoff().identity,
        locator: `${resolved.attempt.originRunId}:${resolved.attempt.attemptId}`,
        id: `attempt.timing:${NiceEvalCurrentRecordAttachments.runnerActivities.attempt.attachment.family}:${NiceEvalCurrentRecordAttachments.runnerActivities.attempt.revision}`,
      };
      let offset = 0;
      if (operation.continuation !== undefined) {
        try {
          offset = inspectionByteOffset(operation.continuation, binding);
        } catch {
          throw new InspectionOperationError({
            code: "restart-required",
            operation: operation.kind,
            reason: "Timing continuation binding changed; restart from the first page.",
          });
        }
      }
      const projected = projectAttemptTiming(traceAttachments(resolved), offset);
      const assertions = readInspectionAssertions(resolved);
      const labels = new Map(
        assertions.state === "available"
          ? assertions.value.entries.map((entry) => [String(entry.entryId), assertionTitle(entry)] as const)
          : [],
      );
      const timing = {
        ...projected,
        activities: projected.activities.map((activity) => {
          const assertionLabel = activity.entryId === undefined ? undefined : labels.get(activity.entryId);
          return assertionLabel === undefined ? activity : { ...activity, assertionLabel };
        }),
      };
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        timing: decodeRequiredResult(operation.kind, InspectionAttemptTimingResultSchema, {
          ...timing,
          ...omitUndefined({ totalDurationMs: archivedAttemptOf(resolved)?.durationMs }),
          ...(timing.hasMore
            ? { continuation: inspectionByteContinuation(binding, offset + timing.activities.length) }
            : {}),
        }),
      };
    }
    case "attempt.reprice": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const page = inspectionPage(source, operation, [operation.locator, closeJson(operation.pricing)], resolved);
      const repricing = projectAttemptRepricing(traceAttachments(resolved), operation.pricing);
      const application = repricingPage(repricing.application, page.offset);
      const judge = repricingPage(repricing.judge, page.offset);
      if (
        page.offset > 0 &&
        application.estimates.length +
          application.missingCallIds.length +
          judge.estimates.length +
          judge.missingCallIds.length ===
          0
      )
        return page.invalid();
      const more =
        application.omittedEstimateCount +
          application.omittedMissingCallIdCount +
          judge.omittedEstimateCount +
          judge.omittedMissingCallIdCount >
        0;
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        repricing: decodeRequiredResult(operation.kind, InspectionRepricingResultSchema, {
          application,
          judge,
          total: repricing.total,
          ...(more ? { continuation: page.next(page.offset + 1) } : {}),
        }),
      };
    }
    case "attempt.usage": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const page = inspectionPage(source, operation, [operation.locator], resolved);
      const usage = attemptUsage(resolved, page.offset);
      const { cacheRead } = usage;
      const totalCosts = pageTotalUsageCosts(usage.totalCosts, page.offset);
      const roles = numberedCollectionPage(cacheRead.roles, page.offset, INSPECTION_USAGE_GROUP_PAGE_SIZE, Infinity);
      const models = numberedCollectionPage(cacheRead.models, page.offset, INSPECTION_USAGE_GROUP_PAGE_SIZE, Infinity);
      const judge =
        usage.judgeUsage.state === "complete" || usage.judgeUsage.state === "partial" ? usage.judgeUsage : undefined;
      if (
        page.offset > 0 &&
        (usage.calls?.length ?? 0) +
          (judge?.calls.length ?? 0) +
          usage.modelGroups.groups.length +
          roles.items.length +
          models.items.length +
          totalCosts.gaps.reduce((count, gap) => count + gap.models.length, 0) ===
          0
      )
        return page.invalid();
      const more =
        (usage.omittedCallCount ?? 0) +
          (judge?.omittedCallCount ?? 0) +
          usage.modelGroups.omittedGroupCount +
          roles.omitted +
          models.omitted >
          0 || totalCosts.gaps.some(({ omittedModelCount }) => omittedModelCount > 0);
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        usage: decodeRequiredResult(operation.kind, InspectionAttemptUsageResultSchema, {
          ...usage,
          totalCosts,
          cacheRead: {
            ...cacheRead,
            roles: roles.items,
            models: models.items,
            omittedRoleCount: roles.omitted,
            omittedModelCount: models.omitted,
          },
          ...(more ? { continuation: page.next(page.offset + 1) } : {}),
        }),
      };
    }
    case "attempt.diff": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      if (archivedAttemptOf(resolved) !== undefined && operation.changeId === undefined)
        return {
          ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
          diff: NOT_ARCHIVED_DIFF,
        };
      const binding = {
        source: source.kind,
        cutoff: source.cutoff().identity,
        locator: `${resolved.attempt.originRunId}:${resolved.attempt.attemptId}`,
        id: JSON.stringify([operation.kind, operation.locator, operation.changeId]),
      };
      let page = 0;
      if (operation.continuation !== undefined) {
        try {
          page = inspectionByteOffset(operation.continuation, binding);
          if (!Number.isSafeInteger(page)) throw new Error("Invalid File Changes page");
        } catch {
          throw new InspectionOperationError({
            code: "restart-required",
            operation: operation.kind,
            reason: "File Changes continuation binding changed; restart from the first page.",
          });
        }
      }
      const diff = projectAttemptDiff(attemptAttachment(resolved, NiceEvalRecordAttachments.fileChanges.family), {
        source: resolved.origin.source,
        changeId: operation.changeId,
        page,
        next: () => inspectionByteContinuation(binding, page + 1),
      });
      if (
        operation.changeId !== undefined &&
        (diff.state === "complete" || diff.state === "partial") &&
        diff.detail === undefined
      ) {
        throw selectionMissing(operation.kind, "Selected file change does not exist");
      }
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        diff: decodeRequiredResult(operation.kind, InspectionAttemptDiffResultSchema, diff),
      };
    }
    case "attempt.sources": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      return {
        ...resultMetadata(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        sources: decodeRequiredResult(
          operation.kind,
          InspectionSourcesResultSchema,
          archivedAttemptOf(resolved) === undefined
            ? projectAttemptSources(
                resolved.origin.source,
                runAttachment(resolved.origin, NiceEvalRecordAttachments.sources.family),
                readInspectionAssertions(resolved),
              )
            : NOT_ARCHIVED_SOURCES,
        ),
      };
    }
    case "attempt.artifact": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const projected = projectAttemptArtifact(resolved, {
        artifactId: operation.artifactId,
        offset: operation.offset,
        limit: operation.limit,
      });
      if (Result.isFailure(projected))
        throw new InspectionOperationError({
          code: projected.failure.code,
          operation: operation.kind,
          reason: projected.failure.reason,
        });
      return {
        ...baseDocument(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]),
        artifact: boundedJson(projected.success),
      };
    }
    case "attempt.artifacts": {
      const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
      const attachment = attemptAttachment(resolved, NiceEvalRecordAttachments.artifacts.attempt.family);
      const projected = attachment === undefined ? undefined : projectArtifactsListing(attachment);
      if (projected !== undefined && Result.isFailure(projected))
        throw new InspectionOperationError(
          {
            code: "inspection-record-integrity-failure",
            operation: operation.kind,
            reason: projected.failure.reason,
          },
          { kind: "identity", identity: { runId: resolved.attempt.originRunId } },
        );
      const value = projected?.success;
      const offset = operation.offset ?? 0;
      const limit = operation.limit ?? 128;
      const total = value?.artifacts.length ?? 0;
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > total ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 128
      )
        throw new InspectionOperationError({
          code: "inspection-request-invalid",
          operation: operation.kind,
          reason: "Artifact listing requires an offset within the collection and a limit from 1 to 128.",
        });
      const metadata = baseDocument(source, operation.kind, attemptRuns(resolved), [], [], [operation.locator]);
      if (attachment === undefined || value === undefined)
        return {
          ...metadata,
          artifacts: {
            state: archivedAttemptOf(resolved) === undefined ? ("not-recorded" as const) : ("not-archived" as const),
          },
        };
      let items = value.artifacts.slice(offset, offset + limit);
      const page = () => ({
        state: "available" as const,
        value: { collection: value.collection, artifacts: items },
        collection: {
          state: offset + items.length < total ? ("bounded-page" as const) : ("complete-page" as const),
          items,
          hasMore: offset + items.length < total,
          nextOffset: offset + items.length < total ? offset + items.length : null,
          total,
        },
        contents: attachment.physical.contents
          .slice(0, ATTACHMENT_CONTENT_METADATA_LIMIT)
          .map(({ logicalHandle, byteLength, digest }) => ({ logicalHandle, byteLength, digest })),
        contentsTruncated: attachment.physical.contents.length > ATTACHMENT_CONTENT_METADATA_LIMIT,
      });
      let artifacts = page();
      // Both public arrays share the page; long labels also consume the fixed JSON budget twice.
      while (
        items.length > 0 &&
        (utf8ByteLength(JSON.stringify(items)) > 128 * 1024 ||
          utf8ByteLength(JSON.stringify(artifacts)) > INSPECTION_RESULT_PAGE_BYTES)
      ) {
        items = items.slice(0, -1);
        artifacts = page();
      }
      if (items.length === 0 && offset < total)
        throw new InspectionOperationError({
          code: "inspection-result-invalid",
          operation: operation.kind,
          reason: "Artifact metadata cannot fit in the Inspection result byte limit.",
        });
      return { ...metadata, artifacts: boundedJson(artifacts) };
    }
    case "runs.compare":
      return comparisonDocument(source, operation);
  }
}

function runsListExplanation(
  source: InspectionFactSource,
  operation: Extract<InspectionOperation, { readonly kind: "run.list" }>,
): unknown {
  const page = runSummaryPage(source, operation);
  return {
    ...runsListBase(source, source.cutoff(), page.items, page.truncated),
    outcome: "explanation" as const,
    factKinds: inspectionProtocolRegistry[operation.kind].factKinds,
    ...(page.continuation === undefined ? {} : { continuation: page.continuation }),
  };
}

function runsListDocument(
  source: InspectionFactSource,
  operation: Extract<InspectionOperation, { readonly kind: "run.list" }>,
): unknown {
  const page = runSummaryPage(source, operation);
  return {
    ...runsListBase(source, source.cutoff(), page.items, page.truncated),
    runs: closeJson(page.items),
    ...(page.continuation === undefined ? {} : { continuation: page.continuation }),
  };
}

function runSummaryPage(source: InspectionFactSource, operation: InspectionOperationFor<"run.list">) {
  const includeHistory = operation.includeHistory ?? false;
  const cutoff = source.cutoff();
  const binding =
    operation.continuation === undefined ? undefined : decodeContinuation(operation.continuation, includeHistory);
  try {
    if (binding !== undefined && binding.cutoffIdentity !== cutoff.identity)
      throw new Error("Publication cutoff changed");
    const { items, next } = listRecordedPlans(source, binding?.afterRunId ?? "", includeHistory);
    return {
      cutoff,
      items,
      truncated: next !== null,
      continuation: next === null ? undefined : encodeContinuation(next, cutoff.identity, includeHistory),
    };
  } catch (cause) {
    throw operationFailure(
      "run.list",
      "Continuation is invalid or its publication cutoff changed; restart run.list",
      cause,
    );
  }
}

function runsListBase(
  source: InspectionFactSource,
  cutoff: ReturnType<InspectionFactSource["cutoff"]>,
  selected: readonly RunSummary[],
  truncated: boolean,
) {
  return {
    outcome: "success" as const,
    operation: "run.list" as const,
    source: sourceProvenance(source, cutoff),
    publicationCutoff: {
      storeGeneration: cutoff.storeGeneration,
      revision: cutoff.revision,
    },
    selection: {
      requestedRunIds: [],
      selectedRunIds: selected.map(({ runId }) => runId),
      missingRunIds: [],
      returnedRunCount: selected.length,
      truncated,
    },
    issues: [],
    evidence: { refs: [] },
  };
}

function encodeContinuation(afterRunId: string, cutoffIdentity: string, includeHistory: boolean): string {
  return encodeBase64UrlUtf8(JSON.stringify(["run.list", cutoffIdentity, afterRunId, includeHistory]));
}

function decodeContinuation(
  token: string,
  includeHistory: boolean,
): {
  readonly cutoffIdentity: string;
  readonly afterRunId: string;
} {
  try {
    const decoded = JSON.parse(decodeBase64UrlUtf8(token)) as unknown;
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 4 ||
      decoded[0] !== "run.list" ||
      decoded[3] !== includeHistory ||
      typeof decoded[1] !== "string" ||
      typeof decoded[2] !== "string"
    ) {
      throw new Error("continuation binding changed");
    }
    return { cutoffIdentity: decoded[1], afterRunId: decoded[2] };
  } catch (cause) {
    throw operationFailure("run.list", "Continuation is invalid or its sealed cutoff changed; restart run.list", cause);
  }
}

function loadForOperation(
  source: InspectionFactSource,
  operation: InspectionOperation,
): {
  readonly selected: readonly LoadedInspectionRun[];
  readonly requestedRunIds: readonly string[];
  readonly missingRunIds: readonly string[];
} {
  if (operation.kind === "project.get")
    return {
      selected: currentSelection(source, operation).selected,
      requestedRunIds: [],
      missingRunIds: [],
    };
  if (operation.kind === "overview.get") {
    const selection = overviewSelection(source, operation);
    return {
      selected: selection.selected,
      requestedRunIds: operation.runIds ?? [],
      missingRunIds: selection.missing,
    };
  }
  if (operation.kind === "experiments.assertions" || operation.kind === "experiment.get") {
    const ids =
      operation.kind === "experiment.get" ? [operation.experimentId] : [...new Set(operation.experimentIds)].sort();
    const { matching: selected, overview } = experimentResults(source, ids, operation.includeHistory);
    for (const id of ids)
      if (!overview.experiments.some((experiment) => experiment.experimentId === id))
        throw selectionMissing(operation.kind, `Experiment ${id} was not found`);
    return { selected, requestedRunIds: [], missingRunIds: [] };
  }
  if (operation.kind === "run.list") return { selected: [], requestedRunIds: [], missingRunIds: [] };
  if (operation.kind === "runs.compare") {
    const left = comparisonSide(source, operation.leftRunIds, operation.leftExperimentIds);
    const right = comparisonSide(source, operation.rightRunIds, operation.rightExperimentIds);
    return {
      selected: uniqueRuns([...left.supporting, ...right.supporting]),
      requestedRunIds: [...operation.leftRunIds, ...operation.rightRunIds],
      missingRunIds: [...left.missing, ...right.missing],
    };
  }
  if ("runId" in operation) {
    const selected = selectRuns(loadSelectedInspectionRuns(source, [operation.runId]), [operation.runId]);
    requireOne(operation.kind, selected.selected, operation.runId);
    return {
      selected: loadSummaryFacts(source, selected.selected[0]!),
      requestedRunIds: [operation.runId],
      missingRunIds: selected.missing,
    };
  }
  const resolved = requireAttemptFromSource(source, operation.kind, operation.locator);
  return {
    selected: attemptRuns(resolved),
    requestedRunIds: [],
    missingRunIds: [],
  };
}

function requireCurrentProject(source: InspectionFactSource, experimentIds?: readonly string[]): FrozenProjectInput {
  const input = projectInput(source);
  if (source.kind === "external-record" || input === undefined || input.cutoffIdentity !== source.cutoff().identity)
    throw new InspectionOperationError({
      code: "current-target-unavailable",
      operation: "project.get",
      reason:
        "Current project declarations are unavailable. Use overview.get or an exact run.get to read recorded results.",
    });
  for (const id of experimentIds ?? [])
    if (!input.target.experiments.some((experiment) => experiment.experimentId === id))
      throw selectionMissing("project.get", `Current Experiment ${JSON.stringify(id)} was not found.`);
  return input;
}

function requireRunResource(
  source: InspectionFactSource,
  operation: InspectionOperationId,
  runId: string,
): LoadedInspectionRunResource {
  const run = loadInspectionRunResource(source, runId);
  if (run === undefined) throw selectionMissing(operation, `Run ${runId} was not found`);
  return run;
}

function inspectionRunValue(run: LoadedInspectionRunResource): InspectionRunValue {
  const { resource, published } = run;
  return decodeRequiredResult("run.get", InspectionRunValueSchema, {
    runId: resource.runId,
    experimentId: resource.experimentId,
    state: resource.state,
    sandboxState: resource.sandboxState,
    ...(resource.published > 0 && published !== undefined ? { context: published.run.context } : {}),
    ...(published?.physical.source === "archive" ? { source: "archive" } : {}),
    startedAt: Date.parse(resource.startedAt),
    ...("completedAt" in resource ? { completedAt: Date.parse(resource.completedAt) } : {}),
    plannedAttempts: (
      published?.run.expectedSlots ??
      resource.slots.map((slot) => ({
        slotId: slot.slotId,
        evalId: slot.evalId,
        attemptOrdinal: slot.attemptOrdinal,
        executionIdentityDigest: slot.executionIdentityDigest,
      }))
    ).map(projectPlannedAttempt),
  });
}

function supportingRunFacts(
  _source: InspectionFactSource,
  run: LoadedInspectionRunResource,
): readonly LoadedInspectionRun[] {
  return run.supporting;
}

function runResourceMetadata<Kind extends InspectionOperationId>(
  source: InspectionFactSource,
  operation: Kind,
  run: LoadedInspectionRunResource,
  supporting: readonly LoadedInspectionRun[],
): InspectionResultMetadata<Kind> {
  const metadata = resultMetadata(source, operation, supporting, [run.resource.runId], [], locators(supporting));
  const { summary, issue } = inspectRunPresentation(
    { runId: run.resource.runId, experimentId: run.resource.experimentId },
    run.published,
  );
  return {
    ...metadata,
    selection: {
      ...metadata.selection,
      selectedRunIds: [run.resource.runId],
      selectedRuns: [summary],
    },
    issues: issue === undefined ? [] : [issue],
  };
}

function runResourceBaseDocument(
  source: InspectionFactSource,
  operation: InspectionOperationId,
  run: LoadedInspectionRunResource,
  supporting: readonly LoadedInspectionRun[],
) {
  const document = baseDocument(source, operation, supporting, [run.resource.runId], [], locators(supporting));
  return {
    ...document,
    selection: {
      ...document.selection,
      selectedRunIds: [run.resource.runId],
    },
  };
}

function loadReferencedOrigins(
  source: InspectionFactSource,
  targets: readonly LoadedInspectionRun[],
): readonly LoadedInspectionRun[] {
  const targetIds = new Set(targets.map(({ run }) => run.runId));
  const originIds = [
    ...new Set(
      targets.flatMap(({ members }) =>
        members.flatMap((member) =>
          member.attempt === null
            ? []
            : [member.attempt.originRunId, member.grading.runId].filter((runId) => !targetIds.has(runId)),
        ),
      ),
    ),
  ];
  return uniqueRuns([...targets, ...loadSelectedInspectionRuns(source, originIds)]);
}

function loadSummaryFacts(source: InspectionFactSource, target: LoadedInspectionRun): readonly LoadedInspectionRun[] {
  return loadReferencedOrigins(source, [target]);
}

function selectRuns(all: readonly LoadedInspectionRun[], runIds: readonly string[]) {
  const byId = new Map<string, LoadedInspectionRun>(all.map((run) => [run.run.runId, run]));
  const requested = [...new Set(runIds)];
  return {
    selected: requested.flatMap((runId) => {
      const run = byId.get(runId);
      return run === undefined ? [] : [run];
    }),
    missing: requested.filter((runId) => !byId.has(runId)),
  };
}

function requireOne(
  operation: InspectionOperationId,
  selected: readonly LoadedInspectionRun[],
  runId: string,
): LoadedInspectionRun {
  const run = selected[0];
  if (run === undefined) {
    throw selectionMissing(operation, `Run ${runId} was not found`);
  }
  return run;
}

function requireAttemptFromSource(
  source: InspectionFactSource,
  operation: InspectionOperationId,
  locator: string,
): ResolvedInspectionAttempt {
  let resolved: ResolvedInspectionAttempt | undefined;
  try {
    resolved = resolveInspectionAttempt(source, locator);
  } catch (cause) {
    if (cause instanceof InspectionGradingNotFoundError) throw selectionMissing(operation, cause.message);
    throw cause;
  }
  if (resolved === undefined) {
    throw selectionMissing(operation, `Attempt ${locator} was not found or is ambiguous`);
  }
  return resolved;
}

function attemptRuns(resolved: ResolvedInspectionAttempt): readonly LoadedInspectionRun[] {
  return uniqueRuns([resolved.origin, ...resolved.targets.map(({ run }) => run)]);
}

/** The previous-result row needs only the published Verdict and score. */
export function selectInspectionAttemptSummary(
  source: InspectionFactSource,
  locator: string,
): Pick<InspectionAttemptResult, "verdict" | "score"> {
  return withinReadDeadline(source, { kind: "attempt.get", locator }, () => {
    const resolved = requireAttemptFromSource(source, "attempt.get", locator);
    return summarizeAttempt(resolved, readInspectionAssertions(resolved));
  });
}

function attemptUsage(resolved: ResolvedInspectionAttempt, page = 0): ReturnType<typeof projectAttemptUsage> {
  return archivedAttemptUsage(resolved) ?? projectAttemptUsage(traceAttachments(resolved), undefined, page);
}

function gradingUsage(resolved: ResolvedInspectionAttempt): ReturnType<typeof projectGradingUsage> {
  return archivedGradingUsage(resolved) ?? projectGradingUsage(traceAttachments(resolved));
}

function traceAttachments(resolved: ResolvedInspectionAttempt): AttemptTraceAttachments {
  const attemptCost = attemptAttachment(resolved, NiceEvalRecordAttachments.attemptCost.family);
  const models = resolved.origin.run.context.execution.models;
  const adapterUsage = attemptAttachment(resolved, NiceEvalRecordAttachments.adapterUsage.family);
  const judgeUsage = attemptAttachment(resolved, NiceEvalRecordAttachments.judgeUsage.family);
  const agentTurns = attemptAttachment(resolved, NiceEvalRecordAttachments.agentTurns.family);
  const turnContexts = attemptAttachment(resolved, NiceEvalRecordAttachments.turnContexts.family);
  const sandboxCommands = attemptAttachment(resolved, NiceEvalRecordAttachments.sandboxCommands.family);
  const runnerActivities = attemptAttachment(resolved, NiceEvalRecordAttachments.runnerActivities.attempt.family);
  const runnerDiagnostics = attemptAttachment(resolved, NiceEvalRecordAttachments.runnerDiagnostics.attempt.family);
  return {
    attemptCost,
    models,
    adapterUsage,
    judgeUsage,
    agentTurns,
    turnContexts,
    sandboxCommands,
    runnerActivities,
    runnerDiagnostics,
    ...omitUndefined({ archived: archivedTraceInput(resolved) }),
  };
}

// @concord-code
// @concord-implements docs/feature/inspection/library.md#attempt-install-facts
function attemptDetail(source: InspectionFactSource, resolved: ResolvedInspectionAttempt): InspectionAttemptResult {
  const assertions = readInspectionAssertions(resolved);
  const { skip } = resolved.grading.document;
  const summary = summarizeAttempt(resolved, assertions);
  const verdict = summary.verdict ?? undefined;
  const agentInstall = readCurrentAttachment(
    NiceEvalCurrentRecordAttachments.agentInstall,
    attemptAttachment(resolved, NiceEvalRecordAttachments.agentInstall.family),
  );
  const detail = {
    ...(archivedAttemptOf(resolved) === undefined ? {} : { source: "archive" as const }),
    sandboxState: resolved.origin.source.readAttemptState?.(resolved.attempt.attemptId, resolved.origin.run.runId) ?? {
      status: "unavailable" as const,
    },
    core: projectAttemptCore(resolved.attempt),
    ...(skip === undefined ? {} : { skip }),
    locator: resolved.locator,
    originRun: projectRunCore(resolved.origin.run),
    targets: resolved.targets.map(({ run, member }) => ({ runId: run.run.runId, member: projectMember(member) })),
    evidence:
      assertions.state === "available"
        ? {
            state: "available" as const,
            entryCount: assertions.value.entries.length,
            sourceSiteCount: assertions.value.sourceSites.length,
          }
        : {
            state: assertions.state,
            entryCount: 0 as const,
          },
    notes: readAttemptNotes(resolved),
    agentInstall:
      agentInstall.state === "available"
        ? { state: "available" as const, value: agentInstall.value }
        : {
            state: "unavailable" as const,
            reason: archivedAttemptOf(resolved) === undefined ? agentInstall.state : ("not-archived" as const),
          },
    diagnostics: projectAttemptDiagnostics(traceAttachments(resolved)),
    // The canonical codec rejects explicit undefined; keep only the causes that exist.
    ...omitUndefined({
      verdictCauses: attemptVerdictCauses(verdict, assertions),
      failedGates: attemptFailedGates(verdict, assertions),
    }),
    stoppedAt: stoppedAssertion(assertions),
    assertions: archivedAssertionIndex(resolved) ?? assertionIndex(assertions),
    sections: attemptSections(resolved),
    ...summary,
    ...attemptGradingFacts(source, resolved),
    evidenceCoverage: attemptEvidenceCoverage(resolved),
    limitations: attemptLimitations(resolved, assertions.state === "available" ? assertions.value.entries : []),
  };
  return detail;
}

function archivedAssertionIndex(
  resolved: ResolvedInspectionAttempt,
): InspectionAttemptResult["assertions"] | undefined {
  const grading = archivedGradingOf(resolved);
  return grading === undefined
    ? undefined
    : {
        state: "not-archived",
        entries: grading.assertions.map(({ entryId, label }) => ({
          entryId,
          title: label,
          display: { label, groupPath: [] },
        })),
      };
}

function assertionIndex(
  assertions: ReturnType<typeof readInspectionAssertions>,
): InspectionAttemptResult["assertions"] {
  if (assertions.state !== "available") {
    return {
      state: assertions.state === "not-recorded" || assertions.state === "not-archived" ? assertions.state : "invalid",
      entries: [],
    };
  }
  return {
    state: "available",
    entries: assertions.value.entries.map((entry) => ({
      entryId: entry.entryId,
      title: assertionTitle(entry),
      display: {
        ...(entry.display.label === undefined ? {} : { label: entry.display.label }),
        groupPath: entry.display.groupPath,
      },
    })),
  };
}

type AttemptSectionState = "available" | "not-recorded" | "not-archived" | "partial" | "unavailable";

function attemptSections(resolved: ResolvedInspectionAttempt): InspectionAttemptResult["sections"] {
  if (archivedAttemptOf(resolved) !== undefined) return archivedSections(resolved);
  const assertions = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.assertions.family),
    NiceEvalCurrentRecordAttachments.assertions.revision,
  );
  const conversation = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.agentTurns.family),
    NiceEvalCurrentRecordAttachments.agentTurns.revision,
  );
  const executionTraces = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.executionTraces.family),
    NiceEvalCurrentRecordAttachments.executionTraces.revision,
  );
  const commands = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.sandboxCommands.family),
    NiceEvalCurrentRecordAttachments.sandboxCommands.revision,
  );
  const timing = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.runnerActivities.attempt.family),
    NiceEvalCurrentRecordAttachments.runnerActivities.attempt.revision,
  );
  const diagnostics = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.runnerDiagnostics.attempt.family),
    NiceEvalCurrentRecordAttachments.runnerDiagnostics.attempt.revision,
  );
  const sources = attachmentSectionState(
    runAttachment(resolved.origin, NiceEvalRecordAttachments.sources.family),
    NiceEvalCurrentRecordAttachments.sources.revision,
  );
  const diff = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.fileChanges.family),
    NiceEvalCurrentRecordAttachments.fileChanges.revision,
  );
  const artifacts = attachmentSectionState(
    attemptAttachment(resolved, NiceEvalRecordAttachments.artifacts.attempt.family),
    NiceEvalCurrentRecordAttachments.artifacts.attempt.revision,
  );
  return {
    assertions: { state: assertions },
    trace: {
      state: combineSectionStates([executionTraces, conversation, commands, timing, diagnostics]),
    },
    sources: { state: sources },
    diff: { state: diff },
    artifacts: { state: artifacts },
    timing: { state: timing },
    usage: {
      state:
        attemptAttachment(resolved, NiceEvalRecordAttachments.adapterUsage.family) === undefined
          ? conversation
          : attachmentSectionState(
              attemptAttachment(resolved, NiceEvalRecordAttachments.adapterUsage.family),
              NiceEvalCurrentRecordAttachments.adapterUsage.revision,
            ),
    },
    conversation: { state: conversation },
    commands: { state: commands },
    diagnostics: { state: diagnostics },
  };
}

function attachmentSectionState(
  attachment: DecodedInspectionAttachment | undefined,
  currentRevision: number | undefined,
): AttemptSectionState {
  if (attachment === undefined) return "not-recorded";
  if (attachment.physical.familyRevision !== currentRevision) return "unavailable";
  return containsState(attachment.value, "partial") ? "partial" : "available";
}

function combineSectionStates(states: readonly AttemptSectionState[]): AttemptSectionState {
  if (states.some((state) => state === "partial")) return "partial";
  if (states.some((state) => state === "available")) return "available";
  if (states.some((state) => state === "unavailable")) return "unavailable";
  return "not-recorded";
}

function containsState(value: InspectionJson, expected: string): boolean {
  if (Array.isArray(value)) return value.some((entry) => containsState(entry, expected));
  if (typeof value !== "object" || value === null) return false;
  const record = value as Readonly<Record<string, InspectionJson>>;
  return record.state === expected || Object.values(record).some((entry) => containsState(entry, expected));
}

function runDetail(
  _all: readonly LoadedInspectionRun[],
  selectedResource: LoadedInspectionRunResource,
): InspectionRunResult {
  type Member = InspectionRunResult["plannedAttempts"][number];
  type Usage = ReturnType<typeof projectAttemptUsage>;
  const selected = selectedResource.published;
  const diagnosticRead = readCurrentAttachment(
    NiceEvalCurrentRecordAttachments.runnerDiagnostics.run,
    selected === undefined
      ? undefined
      : runAttachment(selected, NiceEvalRecordAttachments.runnerDiagnostics.run.family),
  );
  if (diagnosticRead.state === "invalid") {
    throw new InspectionOperationError({
      code: "inspection-result-invalid",
      operation: "run.get",
      reason: diagnosticRead.issues.join(", "),
    });
  }
  const diagnostics =
    diagnosticRead.state === "available"
      ? diagnosticRead.value.segments.map((diagnostic) => ({
          diagnosticId: diagnostic.diagnosticId,
          code: diagnostic.code,
          phase: projectLifecyclePhase(diagnostic.phase),
          summary: diagnostic.summary,
          affectedPlannedAttemptIds: diagnostic.affectedSlotIds ?? [],
        }))
      : [];
  const value = inspectionRunValue(selectedResource);
  const publications = new Map(selectedResource.resource.slots.map((slot) => [slot.slotId, slot.publication]));
  const bindings = new Map(selectedResource.members.map((member) => [member.slotId, member]));
  const unavailableUsage = (): Member["usage"] => ({
    state: "unavailable",
    summary: null,
    totals: unavailableInspectionUsageTotals(),
    limitations: [],
    limitationsTruncated: false,
    omittedLimitationCount: 0,
  });
  const unavailableCoverage = (): Member["coverage"] => ({
    state: "unavailable",
    facts: [],
    limitations: [],
  });
  const projected = value.plannedAttempts.map(
    (
      slot,
    ): {
      readonly member: Member;
      readonly usage: Usage | undefined;
    } => {
      const binding = publications.get(slot.plannedAttemptId);
      if (binding === undefined) throw new Error(`Run ${value.runId} has no Planned attempt ${slot.plannedAttemptId}`);
      const targetMember = bindings.get(slot.plannedAttemptId);
      const resolved =
        targetMember?.attempt == null
          ? undefined
          : resolveInspectionResourceMemberAttempt(selectedResource, targetMember);
      type PublicationBinding = NonNullable<typeof binding>;
      function projectPublication(binding: PublicationBinding): Member["publication"] {
        if (binding.state === "published")
          return {
            state: "published",
            action: binding.action,
            attemptId: binding.attemptId,
            attemptLocator: resolved?.locator ?? binding.attemptLocator,
            originRunId: binding.originRunId,
            originPlannedAttemptId: binding.originSlotId,
            gradingId: decodeRequiredResult("run.get", GradingIdSchema, binding.gradingId),
          };
        if (binding.state === "absent") return { state: "absent", reason: binding.reason };
        return { state: "pending" };
      }
      const publication = projectPublication(binding);
      const metrics = projectPlannedAttemptMetrics(
        value.runId,
        { ...slot, slotId: slot.plannedAttemptId },
        targetMember,
        resolved,
      );
      if (targetMember === undefined) {
        if (publication.state !== "pending" && publication.state !== "absent") {
          throw new Error(
            `Terminal Run ${value.runId} has no binding or absence for Planned attempt ${slot.plannedAttemptId}`,
          );
        }
        function unobservedState() {
          if (publication.state === "absent") {
            return publication.reason === "interrupted-before-publication"
              ? ("interrupted" as const)
              : ("not-dispatched" as const);
          }
          return "pending" as const;
        }
        const limitation = {
          kind: "member-not-observed" as const,
          state: unobservedState(),
        };
        return {
          member: {
            ...slot,
            publication,
            ...metrics,
            state: limitation.state,
            relation: null,
            outcome: null,
            coverage: unavailableCoverage(),
            usage: unavailableUsage(),
            limitations: [limitation],
          },
          usage: undefined,
        };
      }
      if (targetMember.attempt === null) {
        const limitation = {
          kind: "member-not-observed" as const,
          state: targetMember.action,
        };
        return {
          member: {
            ...slot,
            publication,
            ...metrics,
            state: targetMember.action,
            relation: null,
            outcome: null,
            coverage: unavailableCoverage(),
            usage: unavailableUsage(),
            limitations: [limitation],
          },
          usage: undefined,
        };
      }
      if (resolved === undefined) {
        const limitation = {
          kind: "attempt-unresolved" as const,
          originRunId: targetMember.attempt.originRunId,
          attemptId: targetMember.attempt.attemptId,
        };
        return {
          member: {
            ...slot,
            publication,
            ...metrics,
            state: targetMember.action,
            relation: null,
            outcome: null,
            coverage: unavailableCoverage(),
            usage: unavailableUsage(),
            limitations: [limitation],
          },
          usage: undefined,
        };
      }
      const assertions = readInspectionAssertions(resolved);
      const coverageFacts = attemptEvidenceCoverage(resolved);
      const coverageLimitations = attemptLimitations(
        resolved,
        assertions.state === "available" ? assertions.value.entries : [],
      );
      function coverageState(): Member["coverage"]["state"] {
        if (assertions.state === "available") {
          return coverageLimitations.length === 0 && coverageFacts.every(({ status }) => status === "complete")
            ? "complete"
            : "partial";
        }
        if (coverageFacts.length > 0) return "partial";
        return assertions.state === "not-recorded" || assertions.state === "not-archived"
          ? assertions.state
          : "invalid";
      }
      const usage = attemptUsage(resolved);
      const replaced =
        targetMember.action === "regraded" ? baseGradingOf(selectedResource.source, resolved) : undefined;
      const memberLimitations: Member["limitations"] = [
        ...coverageLimitations.map((detail) => ({ kind: "coverage" as const, detail })),
        ...usage.limitations.map((detail) => ({ kind: "usage" as const, detail })),
      ];
      return {
        usage,
        member: {
          ...slot,
          publication,
          ...metrics,
          state: targetMember.action,
          relation: resolved.attempt.originRunId === value.runId ? "origin" : "reference",
          outcome: resolved.attempt.outcome,
          ...(replaced === undefined
            ? {}
            : { replacedGrading: { locator: replaced.locator, verdict: summarizeAttempt(replaced).verdict } }),
          coverage: {
            state: coverageState(),
            facts: coverageFacts,
            limitations: coverageLimitations,
          },
          usage: {
            state: usage.state,
            summary:
              usage.state === "complete" || usage.state === "partial"
                ? {
                    turnCount: usage.turns.length + usage.omittedTurnCount,
                    observationCount: usage.observations.length + usage.omittedObservationCount,
                  }
                : null,
            totals: usage.totals,
            limitations: usage.limitations,
            limitationsTruncated: usage.limitationsTruncated,
            omittedLimitationCount: usage.omittedLimitationCount,
          },
          limitations: memberLimitations,
        },
      };
    },
  );
  const members = projected.map(({ member }) => member);
  const locatedLimitations = members.flatMap((member) =>
    member.limitations.map((limitation) => ({
      plannedAttemptId: member.plannedAttemptId,
      locator: member.publication.state === "published" ? member.publication.attemptLocator : null,
      limitation,
    })),
  );
  const usageResults = projected.flatMap(({ usage }) => (usage === undefined ? [] : [usage]));
  const observed = members.filter(({ relation }) => relation !== null).length;
  const incompleteUsage =
    observed !== members.length || usageResults.some(({ state }) => state !== "complete" && state !== "not-archived");
  const coverageLimitations = locatedLimitations.filter(({ limitation }) => limitation.kind !== "usage");
  const usageLimitations = locatedLimitations.filter(({ limitation }) => limitation.kind !== "coverage");
  return {
    value,
    members: selectedResource.members.map(projectMember),
    diagnostics,
    attempts: selected?.attempts.map(projectAttemptCore) ?? [],
    denominator: {
      expected: selectedResource.resource.expected,
      published: selectedResource.resource.published,
      missing: selectedResource.resource.missing,
    },
    plannedAttempts: members,
    coverage: {
      state: aggregateRunOverviewState(members.map(({ coverage }) => coverage.state)),
      expectedMemberCount: members.length,
      observedMemberCount: observed,
      completeMemberCount: members.filter(({ coverage }) => coverage.state === "complete").length,
      factCount: members.reduce((total, { coverage }) => total + coverage.facts.length, 0),
      limitations: coverageLimitations,
    },
    usage: {
      state: aggregateRunOverviewState(members.map(({ usage }) => usage.state)),
      expectedMemberCount: members.length,
      observedMemberCount: observed,
      recordedAttemptCount: usageResults.filter(
        ({ state, totals }) =>
          state === "complete" ||
          state === "partial" ||
          (state === "not-archived" && (totals.inputTotalTokens?.value ?? totals.outputTokens.value) !== null),
      ).length,
      totals: combineInspectionUsageTotals(usageResults, incompleteUsage),
      limitations: usageLimitations,
    },
    limitations: locatedLimitations,
  };
}

function aggregateRunOverviewState(
  states: readonly InspectionRunResult["coverage"]["state"][],
): InspectionRunResult["coverage"]["state"] {
  if (states.length === 0 || states.every((state) => state === "complete")) return "complete";
  if (states.every((state) => state === "unavailable")) return "unavailable";
  if (states.every((state) => state === "not-recorded")) return "not-recorded";
  // A position without a result says nothing about what the archive kept, and is listed as a limitation of its own.
  if (states.every((state) => state === "not-archived" || state === "unavailable")) return "not-archived";
  if (states.every((state) => state === "invalid")) return "invalid";
  return "partial";
}

function attemptEvidenceCoverage(resolved: ResolvedInspectionAttempt): InspectionAttemptResult["evidenceCoverage"] {
  const entries = new Map<string, InspectionAttemptResult["evidenceCoverage"][number]>();
  const visit = (value: InspectionJson): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as Readonly<Record<string, InspectionJson>>;
    const coverage = record.evidenceCoverage;
    if (typeof coverage === "object" && coverage !== null && !Array.isArray(coverage)) {
      for (const [channel, raw] of Object.entries(coverage)) {
        if (!isAttemptCoverageChannel(channel)) continue;
        const detail =
          typeof raw === "object" && raw !== null && !Array.isArray(raw)
            ? (raw as Readonly<Record<string, InspectionJson>>)
            : undefined;
        function recordedStatus(): string | undefined {
          if (typeof raw === "string") return raw;
          if (typeof detail?.status === "string") return detail.status;
          if (typeof detail?.state === "string") return detail.state;
          return undefined;
        }
        const status = recordedStatus();
        if (status === undefined) continue;
        if (status !== "complete" && status !== "partial" && status !== "unavailable") continue;
        const reason = typeof detail?.reason === "string" ? detail.reason : undefined;
        const item: InspectionAttemptResult["evidenceCoverage"][number] = {
          channel,
          status,
          ...(reason === undefined ? {} : { reason }),
        };
        entries.set(`${channel}\u0000${status}\u0000${reason ?? ""}`, item);
      }
    }
    Object.values(record).forEach(visit);
  };
  for (const attachment of resolved.origin.attachments) {
    if (
      attachment.physical.ownerKind !== "attempt" ||
      attachment.physical.ownerAttemptId !== resolved.attempt.attemptId
    )
      continue;
    visit(attachment.value);
  }
  return [...entries.values()];
}

function attemptLimitations(
  resolved: ResolvedInspectionAttempt,
  entries: readonly {
    readonly materials: {
      readonly coverage: AssertionCoverage;
      readonly limitations: readonly AssertionLimitation[];
    };
  }[],
): InspectionAttemptResult["limitations"] {
  const limitations: InspectionAttemptResult["limitations"][number][] = [];
  for (const entry of entries) {
    const coverage = entry.materials.coverage;
    switch (coverage.state) {
      case "complete":
        break;
      case "partial":
        limitations.push({
          owner: "assertion-material",
          state: coverage.state,
          reason: coverage.reason,
          limitations: entry.materials.limitations,
        });
        break;
      case "unavailable":
        limitations.push({
          owner: "assertion-material",
          state: coverage.state,
          reason: coverage.reason,
          limitations: entry.materials.limitations,
        });
        break;
      case "not-applicable":
        limitations.push({
          owner: "assertion-material",
          state: coverage.state,
          reason: coverage.reason,
          limitations: entry.materials.limitations,
        });
        break;
    }
  }
  const coverage = attemptEvidenceCoverage(resolved);
  if (Array.isArray(coverage)) {
    for (const entry of coverage) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry) || entry.status === "complete") continue;
      limitations.push(entry);
    }
  }
  return limitations;
}

function isAttemptCoverageChannel(
  value: string,
): value is InspectionAttemptResult["evidenceCoverage"][number]["channel"] {
  return (
    value === "events" ||
    value === "actions" ||
    value === "messages" ||
    value === "usage" ||
    value === "status" ||
    value === "data"
  );
}

function comparisonDocument(source: InspectionFactSource, operation: InspectionOperationFor<"runs.compare">): unknown {
  const left = comparisonSide(source, operation.leftRunIds, operation.leftExperimentIds);
  const right = comparisonSide(source, operation.rightRunIds, operation.rightExperimentIds);
  const leftExperiments = new Set(left.runs.map(({ run }) => run.experimentId));
  const rightExperiments = new Set(right.runs.map(({ run }) => run.experimentId));
  const crossExperimentPair =
    leftExperiments.size === 1 && rightExperiments.size === 1 && [...leftExperiments][0] !== [...rightExperiments][0];
  const leftMembers = comparisonMembers(left.positions);
  const rightMembers = comparisonMembers(right.positions);
  const issues: InspectionJson[] = [
    ...left.missing.map((runId) => closeJson({ code: "selection-run-missing", side: "left", runId })),
    ...right.missing.map((runId) => closeJson({ code: "selection-run-missing", side: "right", runId })),
  ];
  const outcomes = (positions: readonly ComparisonPosition[]) =>
    positions.map(({ run, slot, resolved }) => ({
      stoppedEarly: run.members.some(
        (member) =>
          member.slotId === slot.slotId && member.attempt === null && member.absenceReason === "early-exit-satisfied",
      ),
      stratum: crossExperimentPair ? "" : run.run.experimentId,
      evalId: slot.evalId,
      attempt:
        resolved === undefined
          ? undefined
          : {
              locator: resolved.locator,
              executionId: `${resolved.attempt.originRunId}\u0000${resolved.attempt.attemptId}`,
              grading: {
                id: resolved.grading.document.gradingId,
                identity: resolved.grading.document.gradingIdentityDigest,
                order: resolved.grading.run.physical.createdRevision,
              },
              ...summarizeAttempt(resolved, readInspectionAssertions(resolved)),
            },
    }));
  const evalDifference = compareEvals(outcomes(left.positions), outcomes(right.positions));
  return {
    ...baseDocument(
      source,
      operation.kind,
      [...left.runs, ...right.runs],
      [...operation.leftRunIds, ...operation.rightRunIds],
      [...left.missing, ...right.missing],
      [...leftMembers.map(({ locator }) => locator), ...rightMembers.map(({ locator }) => locator)],
      issues,
    ),
    comparison: boundedJson(
      {
        left: {
          experimentIds: operation.leftExperimentIds ?? [],
          runs: left.runs.map(({ run }) => projectRunCore(run)),
          members: leftMembers,
        },
        right: {
          experimentIds: operation.rightExperimentIds ?? [],
          runs: right.runs.map(({ run }) => projectRunCore(run)),
          members: rightMembers,
        },
        evalDifference,
        gate: operation.maxDrop === undefined ? null : dropGate(evalDifference, operation.maxDrop),
      },
      INSPECTION_EXPERIMENT_PAGE_BYTES,
    ),
  };
}

interface ComparisonPosition {
  readonly run: LoadedInspectionRun;
  readonly slot: LoadedInspectionRun["run"]["expectedSlots"][number];
  readonly resolved: ResolvedInspectionAttempt | undefined;
}

/** Exact Runs contribute every planned position. Experiments contribute what `experiment.get` selects. */
function comparisonSide(
  source: InspectionFactSource,
  runIds: readonly string[],
  experimentIds: readonly string[] = [],
): {
  readonly runs: readonly LoadedInspectionRun[];
  readonly supporting: readonly LoadedInspectionRun[];
  readonly missing: readonly string[];
  readonly positions: readonly ComparisonPosition[];
} {
  const exact = loadReferencedOrigins(source, loadSelectedInspectionRuns(source, runIds));
  const requested = selectRuns(exact, runIds);
  const positions = requested.selected.flatMap((run) => comparisonPositions(exact, run));
  if (experimentIds.length === 0)
    return { runs: requested.selected, supporting: exact, missing: requested.missing, positions };

  const { matching, selected, overview } = experimentResults(source, experimentIds);
  const planned = new Set<string>();
  const published = new Set<string>();
  for (const { experimentId, evalId, members } of overview.cells)
    for (const { attemptOrdinal, publication } of members) {
      const key = positionKey(experimentId, evalId, attemptOrdinal);
      planned.add(key);
      if (publication.state === "published") published.add(key);
    }
  const explicit = new Set(requested.selected.map(({ run }) => run.runId));
  const current = matching
    .filter(({ run }) => !explicit.has(run.runId))
    .flatMap((run) => comparisonPositions(selected, run))
    .flatMap(({ run, slot, resolved }) => {
      const key = positionKey(run.run.experimentId, slot.evalId, slot.attemptOrdinal);
      return planned.has(key) ? [{ run, slot, resolved: published.has(key) ? resolved : undefined }] : [];
    });
  for (const experimentId of experimentIds) {
    const usable = overview.cells.some(
      (cell) =>
        cell.experimentId === experimentId && cell.members.some(({ publication }) => publication.state === "published"),
    );
    if (!usable)
      throw selectionMissing(
        "runs.compare",
        `exp:${experimentId} has no usable results. Run the Experiment, or select a recorded run:<id>.`,
      );
  }
  return {
    runs: uniqueRuns([...requested.selected, ...matching]),
    supporting: uniqueRuns([...exact, ...selected]),
    missing: requested.missing,
    positions: [...positions, ...current],
  };
}

function comparisonPositions(all: readonly LoadedInspectionRun[], run: LoadedInspectionRun): ComparisonPosition[] {
  const members = new Map(run.members.map((member) => [member.slotId, member]));
  return run.run.expectedSlots.map((slot) => {
    const member = members.get(slot.slotId);
    return {
      run,
      slot,
      resolved: member === undefined ? undefined : resolveInspectionMemberAttempt(all, run, member),
    };
  });
}

function comparisonMembers(positions: readonly ComparisonPosition[]) {
  return positions.flatMap(({ run, slot, resolved }) =>
    resolved === undefined
      ? []
      : [
          {
            runId: run.run.runId,
            plannedAttemptId: slot.slotId,
            evalId: slot.evalId,
            attemptOrdinal: slot.attemptOrdinal,
            locator: resolved.locator,
          },
        ],
  );
}

function baseDocument(
  source: InspectionFactSource,
  operation: InspectionOperationId,
  selectedInput: readonly LoadedInspectionRun[],
  requestedRunIds: readonly string[],
  missingRunIds: readonly string[],
  evidence: readonly string[],
  issues: readonly InspectionJson[] = [],
) {
  const selected = uniqueRuns(selectedInput);
  const cutoff = source.cutoff();
  return {
    outcome: "success" as const,
    operation,
    source: sourceProvenance(source, cutoff),
    publicationCutoff: {
      storeGeneration: cutoff.storeGeneration,
      revision: cutoff.revision,
    },
    selection: {
      requestedRunIds,
      selectedRunIds: selected.map(({ run }) => run.runId),
      missingRunIds,
    },
    issues: issues,
    evidence: { refs: [...new Set(evidence)].sort() },
  };
}

function resultMetadata<Kind extends InspectionOperationId>(
  source: InspectionFactSource,
  operation: Kind,
  selectedInput: readonly LoadedInspectionRun[],
  requestedRunIds: readonly string[],
  missingRunIds: readonly string[],
  evidence: readonly string[],
): InspectionResultMetadata<Kind> {
  const selected = uniqueRuns(selectedInput);
  const cutoff = source.cutoff();
  const presentation =
    operation === "overview.get" || operation === "project.get" || operation === "experiment.get"
      ? selected.map((run) => inspectRunPresentation({ runId: run.run.runId, experimentId: run.run.experimentId }, run))
      : undefined;
  return {
    outcome: "success" as const,
    operation,
    source: sourceProvenance(source, cutoff),
    publicationCutoff: {
      storeGeneration: cutoff.storeGeneration,
      revision: cutoff.revision,
    },
    selection: {
      requestedRunIds,
      selectedRunIds: selected.map(({ run }) => run.runId),
      missingRunIds,
      ...(presentation === undefined
        ? {}
        : {
            selectedRuns: presentation
              .map(({ summary }) => summary)
              .sort((left, right) => compareCanonicalIdentity(left.runId, right.runId)),
          }),
    },
    issues: presentation?.flatMap(({ issue }) => (issue === undefined ? [] : [issue])) ?? [],
    evidence: {
      refs: [...new Set(evidence)].sort(),
    },
  };
}

function decodeRequiredResult<S extends Schema.ConstraintDecoder<unknown>>(
  operation: InspectionOperationId,
  schema: S,
  input: unknown,
): S["Type"] {
  const decoded = Schema.decodeUnknownResult(schema, {
    onExcessProperty: "error",
  })(input);
  if (Result.isFailure(decoded)) {
    throw new InspectionOperationError({
      code: "inspection-result-invalid",
      operation,
      reason: String(decoded.failure),
    });
  }
  return decoded.success;
}

function repricingPage(source: InspectionRepricingResult["application"], page: number) {
  const estimates = numberedCollectionPage(
    source.estimates,
    page,
    INSPECTION_USAGE_CALL_PAGE_SIZE,
    INSPECTION_USAGE_CALL_PAGE_BYTES,
  );
  const missing = numberedCollectionPage(
    source.missingCallIds,
    page,
    INSPECTION_USAGE_CALL_PAGE_SIZE,
    INSPECTION_USAGE_CALL_PAGE_BYTES,
  );
  return {
    ...source,
    estimates: estimates.items,
    missingCallIds: missing.items,
    omittedEstimateCount: estimates.omitted,
    omittedMissingCallIdCount: missing.omitted,
  };
}

function inspectionPage(
  source: InspectionFactSource,
  operation: { readonly kind: InspectionOperationId; readonly continuation?: string | undefined },
  request: readonly unknown[],
  resolved?: ResolvedInspectionAttempt,
) {
  const binding = {
    source: source.kind,
    cutoff: source.cutoff().identity,
    locator: resolved === undefined ? "" : `${resolved.attempt.originRunId}:${resolved.attempt.attemptId}`,
    id: new InspectionSha256()
      .update(new TextEncoder().encode(JSON.stringify([operation.kind, ...request])))
      .digestHex(),
  };
  const invalid = (): never => {
    throw new InspectionOperationError({
      code: "restart-required",
      operation: operation.kind,
      reason: "Continuation does not match this operation and cutoff; restart from the first page.",
    });
  };
  let offset = 0;
  let index = 0;
  if (operation.continuation !== undefined) {
    try {
      const cursor = readInspectionByteContinuation(operation.continuation, binding);
      if ((operation.kind === "experiment.get") !== (cursor.page !== undefined)) return invalid();
      offset = cursor.offset;
      index = cursor.page ?? 0;
    } catch {
      return invalid();
    }
    if (!Number.isSafeInteger(offset) || offset === 0) return invalid();
  }
  return {
    offset,
    index,
    invalid,
    next: (offset: number, index?: number) => inspectionByteContinuation(binding, offset, index),
  };
}

function locators(runs: readonly LoadedInspectionRun[]): readonly string[] {
  return runs.flatMap(({ attempts, gradings }) => [
    ...attempts.map(({ attemptId }) => encodeAttemptLocator(attemptId)),
    ...gradings.filter(({ cause }) => cause !== "executed").map(encodeGradedLocator),
  ]);
}

function uniqueRuns(runs: readonly LoadedInspectionRun[]): readonly LoadedInspectionRun[] {
  return [...new Map(runs.map((run) => [run.run.runId, run] as const)).values()];
}

function closeJson(value: unknown): InspectionJson {
  const closed = closeInspectionJson(value);
  if (isInspectionCodecError(closed)) throw closed;
  return closed as InspectionJson;
}

function boundedJson(value: unknown, byteLimit = INSPECTION_RESULT_PAGE_BYTES): InspectionJson {
  const closed = closeJson(value);
  const byteLength = utf8ByteLength(JSON.stringify(closed));
  if (byteLength <= byteLimit) return closed;
  return closeJson({
    state: "omitted",
    reason: "inspection-result-byte-limit",
    byteLimit,
  });
}

function sourceProvenance(
  source: InspectionFactSource,
  cutoff: ReturnType<InspectionFactSource["cutoff"]>,
): InspectionSourceProvenance {
  return {
    kind: source.kind,
    publicationCutoffIdentity: cutoff.identity,
  };
}

function evaluateInspectionOperation(
  operation: InspectionOperationId,
  evaluate: () => unknown,
): InspectionOperationDocument {
  try {
    const decoded = decodeInspectionDocument(evaluate());
    if (!decoded.success) {
      throw new InspectionOperationError({ code: "inspection-result-invalid", operation, reason: decoded.reason });
    }
    const value = decoded.value;
    if (value.outcome === "failure" || value.operation !== operation) {
      throw new InspectionOperationError({
        code: "inspection-result-invalid",
        operation,
        reason: "expected matching operation document",
      });
    }
    return value;
  } catch (cause) {
    throw evaluationFailure(operation, normalizeEvaluationCause(cause));
  }
}

function evaluateInspectionSuccess<Kind extends InspectionOperationId>(
  operation: Kind,
  evaluate: () => unknown,
): InspectionSuccessDocumentFor<Kind> {
  try {
    const decoded = decodeInspectionDocument(evaluate());
    if (!decoded.success) {
      throw new InspectionOperationError({ code: "inspection-result-invalid", operation, reason: decoded.reason });
    }
    const narrowed = narrowInspectionSuccess(decoded.value, operation);
    if (!narrowed.success) {
      throw new InspectionOperationError({ code: "inspection-result-invalid", operation, reason: narrowed.reason });
    }
    return narrowed.value;
  } catch (cause) {
    throw evaluationFailure(operation, normalizeEvaluationCause(cause));
  }
}

type InspectionEvaluationCause =
  | InspectionOperationError
  | InspectionUnsupportedFormatError
  | InspectionExecutionTraceError
  | RecordIntegrityFailure
  | { readonly _tag: "InspectionCodecFailure"; readonly error: InspectionCodecError }
  | ExternalCause;

function normalizeEvaluationCause(cause: unknown): InspectionEvaluationCause {
  if (cause instanceof InspectionOperationError) return cause;
  if (cause instanceof InspectionUnsupportedFormatError) return cause;
  if (cause instanceof InspectionExecutionTraceError) return cause;
  if (cause instanceof RecordIntegrityFailure) return cause;
  if (isInspectionCodecError(cause)) return { _tag: "InspectionCodecFailure", error: cause };
  return normalizeExternalCause(cause);
}

function evaluationFailure(
  operation: InspectionOperationId,
  cause: InspectionEvaluationCause,
): InspectionOperationError | InspectionCodecError {
  switch (cause._tag) {
    case "InspectionOperationError":
      return cause;
    case "InspectionUnsupportedFormatError":
      return new InspectionOperationError({ code: "unsupported-format", operation, reason: cause.message });
    case "InspectionExecutionTraceError":
      return executionTraceFailure(operation, cause);
    case "RecordIntegrityFailure":
      return integrityFailure(operation, cause);
    case "InspectionCodecFailure":
      return cause.error;
    case "Error":
    case "Object":
    case "ThrownValue":
      return operationFailure(operation, "Inspection operation failed", cause);
    default:
      return cause satisfies never;
  }
}

function executionTraceFailure(
  operation: InspectionOperationId,
  cause: InspectionExecutionTraceError,
): InspectionOperationError {
  return new InspectionOperationError(
    {
      code: cause.code,
      operation,
      reason: cause.message,
    },
    { kind: "cause", cause },
  );
}

function selectionMissing(operation: InspectionOperationId, reason: string, cause?: unknown): InspectionOperationError {
  return new InspectionOperationError(
    {
      code: "inspection-selection-missing",
      operation,
      reason,
    },
    cause === undefined ? { kind: "none" } : { kind: "cause", cause: normalizeExternalCause(cause) },
  );
}

function operationFailure(operation: InspectionOperationId, reason: string, cause?: unknown): InspectionOperationError {
  return new InspectionOperationError(
    {
      code: "inspection-operation-failed",
      operation,
      reason,
    },
    cause === undefined ? { kind: "none" } : { kind: "cause", cause: normalizeExternalCause(cause) },
  );
}

function integrityFailure(operation: InspectionOperationId, cause: RecordIntegrityFailure): InspectionOperationError {
  return new InspectionOperationError(
    {
      code: "inspection-record-integrity-failure",
      operation,
      reason: "The selected sealed Run does not form a closed Record publication.",
    },
    { kind: "identity", identity: { runId: cause.runId } },
  );
}
