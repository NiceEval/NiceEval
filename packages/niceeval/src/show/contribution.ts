// @concord-file
// @concord-implements docs/feature/inspection/cli.md
import { inspectionByteOffset } from "../inspection/continuation.ts";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { InspectionRepricingInputSchema } from "../inspection/repricing.ts";
import { decodeAgentJudgeTrace, type AgentJudgeTrace } from "../assertions/agent-judge-audit.ts";
import { InspectionArtifactLimits } from "../inspection/artifacts.ts";
import { decodeBase64Bytes, InspectionSha256 } from "../inspection/bytes.ts";
import { ExecutionTraceOutcomeSchema } from "../record/family/execution-traces/schema.ts";
import { Effect, Result, Schema } from "effect";

import { CliArguments, CliInvocationFacts, CliOutput, type CliOptionDefinition } from "../cli/application.ts";
import { CliFeatureError, type CliCommandContribution } from "../cli/contribution.ts";
import { cliFailureDisplay } from "../cli/feature-failure.ts";
import { normalizeInspectionCliCause, type InspectionCliCause } from "../inspection/cli/cause.ts";
import {
  InspectionOperationError,
  externalInspectionSource,
  openInspectionSource,
  operationalInspectionSource,
  selectInspectionOperation,
} from "../inspection/index.ts";
import { selectInspectionAttemptSummary } from "../inspection/select.ts";
import { ExperimentIdSchema, RunIdSchema } from "../record/codec/identifiers.ts";
import { ProjectConfiguration } from "../cli/project-configuration.ts";
import { CurrentTargetUnavailable } from "../experiment/host/current.ts";
import { normalizeExperimentHostCause } from "../experiment/host/types.ts";
import { omitUndefined } from "../shared/omit-undefined.ts";
import { openCurrentProjectSource, openDeclaredRunsSource } from "../inspection/project-source.ts";
import {
  renderComparison,
  comparisonGateFailure,
  renderAttempt,
  renderAssertions,
  renderAssertionMatrix,
  renderArtifact,
  renderAssertionPage,
  renderReferences,
  renderDiff,
  renderExperiment,
  renderOverview,
  renderCurrentExperimentNeedsRun,
  currentProjectNextCommands,
  renderRun,
  renderSources,
  renderTiming,
  renderTrace,
  renderTraceDetail,
  renderTraceKeys,
  renderUsage,
} from "./render.ts";
import {
  projectAttempt,
  projectDiff,
  projectExperiment,
  projectOverview,
  projectRun,
  projectSources,
  projectTiming,
  projectTrace,
  projectTraceDetail,
  projectUsage,
} from "./model.ts";

import type { AssertionDetailResult } from "../inspection/assertion-result.ts";
import { canonicalInspectionJson } from "../inspection/canonical.ts";
import {
  INSPECTION_FAILURE_EXIT_CODE,
  inspectionFailureDocument,
  inspectionSourceFailureDetail,
} from "../inspection/cli/failure.ts";
import { explainInspectionOperation } from "../inspection/select.ts";
import {
  compareCommand,
  INSPECTION_SELECTIONS,
  inspectionFlagProblem,
  inspectionSelection,
  parseComparisonSide,
  parseInspectionAddress,
  showCommand,
  viewCommand,
  withRecordFlag,
  type InspectionFlag,
} from "../inspection/addressing.ts";
import {
  INSPECTION_EXECUTION_IDS,
  inspectionSelectionsOf,
  inspectionUsageLines,
  optionHelpLines,
} from "../inspection/cli/help.ts";
import {
  atOffset,
  continuesByOffset,
  decodeExperimentIds,
  decodeRunIds,
  inspectionOperations,
} from "../inspection/operations.ts";
import type { InspectionDocument, InspectionOperationId } from "../inspection/protocol.ts";

const help = (summary: string) => Object.freeze({ summary, visibility: "public" as const });
const option = (value: CliOptionDefinition): CliOptionDefinition => Object.freeze(value);
export const SHOW_CLI_OPTIONS = Object.freeze({
  json: option({ type: "boolean", help: help("Print Inspection documents as JSON Lines.") }),
  explain: option({ type: "boolean", help: help("Explain the facts read by this selection.") }),
  record: option({ type: "string", help: help("Read an external Record.") }),
  all: option({ type: "boolean", help: help("Show Attempts hidden by the compact Results view.") }),
  reference: option({ type: "boolean", help: help("Show earlier results for current targets that need a run.") }),
  "include-history": option({
    type: "boolean",
    help: help("Include earlier Runs in the Run list, Experiment results, or an external Record overview."),
  }),
  continuation: option({ type: "string", help: help("Read the next page with the same selection and filters.") }),
  trace: option({ type: "string", help: help("Select an execution trace by author or persisted ID.") }),
  from: option({ type: "string", help: help("Start execution at a stable event ID within the selected trace.") }),
  key: option({
    type: "string",
    multiple: true,
    help: help("Find an exact imported event key; repeat for more keys."),
  }),
  actor: option({ type: "string", help: help("Filter execution events by exact actor ID.") }),
  type: option({ type: "string", help: help("Filter execution events by exact event type.") }),
  outcome: option({
    type: "string",
    help: help("Filter execution events by outcome: completed, rejected, failed, or cancelled."),
  }),
  eval: option({ type: "string", help: help("Filter the Experiment assertions matrix by Eval prefix.") }),
  reprice: option({ type: "string", help: help("Reprice usage using a JSON pricing file.") }),
  full: option({ type: "boolean", help: help("Include complete materials for one Assertion ID.") }),
  unmet: option({ type: "boolean", help: help("Show only failed, unmet, or below-max assertions.") }),
  compact: option({ type: "boolean", help: help("Render Run planned attempts as a compact table.") }),
  output: option({ type: "string", help: help("Write an attachment or an Assertion image to this file.") }),
  help: option({ type: "boolean", short: "h", help: help("Print show help.") }),
} satisfies Readonly<Record<InspectionFlag | "json" | "explain" | "record" | "help", CliOptionDefinition>>);
export const COMPARE_CLI_OPTIONS = Object.freeze({
  json: option({ type: "boolean", help: help("Print Inspection documents as JSON Lines.") }),
  "max-drop": option({
    type: "string",
    help: help("Allowed drop: percentage points for pass rates, points for scores. Exits 0, 1, or 3 if undecided."),
  }),
  help: option({ type: "boolean", short: "h", help: help("Print compare help.") }),
} satisfies Readonly<Record<string, CliOptionDefinition>>);
const SHOW_HELP = `niceeval show — inspect results in the terminal

Usage:
${inspectionUsageLines("show", SHOW_CLI_OPTIONS)}

@<locator> reads the grading made during the execution; @<locator>/<grading ID> reads a later one.
Every line also accepts --record <file>, --json and --explain.
--all, --compact, --unmet and --output do not combine with --json.
An execution ID starts with ${INSPECTION_EXECUTION_IDS}, or is the SHA-256 of evidence.

Options:
${optionHelpLines(SHOW_CLI_OPTIONS)}
`;
const COMPARE_HELP = `niceeval compare — compare two groups of Runs or Experiments

Usage:
  niceeval compare <object>... -- <object>... [--max-drop <n>] [--json]

Objects: ${inspectionSelectionsOf("compare")
  .map((kind) => INSPECTION_SELECTIONS[kind].syntax)
  .join(", ")}, or a bare Run ID. exp:<id> compares the results that show exp:<id> selects.
--max-drop <n> allows the candidate to be n percentage points (pass rate) or n points (score) below the baseline.
Exit codes with --max-drop: 0 the 95% interval stays within the allowed drop; 1 all of it is beyond; 3 insufficient evidence.

Options:
${optionHelpLines(COMPARE_CLI_OPTIONS)}
`;
type Requirements = CliArguments | CliInvocationFacts | CliOutput | ProjectConfiguration;
type Error = CliFeatureError<InspectionCliCause>;
const failure = (operation: string, cause: unknown, exitCode = 1): Error => {
  const normalized = normalizeInspectionCliCause(cause);
  const detail = showFailureDetail(normalized);
  let display: string | undefined;
  if (detail !== undefined) display = `show ${operation} failed: ${detail}\n`;
  return new CliFeatureError({
    feature: "show",
    operation,
    cause: normalized,
    exitCode,
    display: cliFailureDisplay(cause, { feature: "show", operation, display }),
  });
};

function currentTargetUnavailable(reason: string): string {
  return `current-target-unavailable: ${reason}\nList recorded Runs with niceeval show runs --include-history\nOpen one Run with niceeval show run:<run-id>`;
}

function showFailureDetail(cause: InspectionCliCause): string | undefined {
  switch (cause._tag) {
    case "CurrentTargetUnavailable":
      return currentTargetUnavailable(cause.reason);
    case "InspectionSourceError": {
      const detail = inspectionSourceFailureDetail(cause);
      return `${detail.code}: ${detail.reason}`;
    }
    case "InspectionIntegrityError":
      return `Record integrity failure for sealed Run ${cause.runId}.`;
    case "InspectionOperationError": {
      const failure = cause.failure;
      switch (failure._tag) {
        case "current-target-unavailable":
          return currentTargetUnavailable(cause.reason);
        case "inspection-record-integrity-failure": {
          const identity = cause.identity;
          return `Record integrity failure${identity === undefined ? "" : ` for sealed Run ${identity.runId}`}.`;
        }
        case "inspection-read-deadline-exceeded":
          return `${cause.code}: ${cause.reason}\n${cause.correction}`;
        case "unsupported-format":
        case "inspection-selection-missing":
        case "inspection-request-invalid":
        case "inspection-result-invalid":
          return cause.reason;
        case "inspection-operation-failed":
        case "evidence-budget-exceeded":
        case "restart-required":
          return "The Inspection operation could not be completed.";
        default:
          return failure satisfies never;
      }
    }
    case "InspectionCodecFailure":
    case "Error":
    case "Object":
    case "ThrownValue":
      return undefined;
    default:
      return cause satisfies never;
  }
}
const write = (channel: "stdout" | "stderr", value: string) =>
  Effect.flatMap(CliOutput, (output) =>
    channel === "stdout" ? output.writeStdout(value) : output.writeStderr(value),
  ).pipe(Effect.mapError((cause) => failure(`write ${channel}`, cause)));
const usage = (message: string) => write("stderr", `${message}\n`).pipe(Effect.as(1));

/** Separates "cannot tell" from a regression (1) and from the crash (2) and interrupt (130) codes. */
const INSUFFICIENT_EVIDENCE_EXIT_CODE = 3;

interface ComparisonSelection {
  readonly runIds: readonly Schema.Schema.Type<typeof RunIdSchema>[];
  readonly experimentIds: readonly Schema.Schema.Type<typeof ExperimentIdSchema>[];
}

function parseComparisonSelection(positionals: readonly string[]): ComparisonSelection {
  const side = parseComparisonSide(positionals);
  return { runIds: decodeRunIds(side.runIds), experimentIds: decodeExperimentIds(side.experimentIds) };
}

function runShow(
  argv: readonly string[],
  comparison?: {
    left: ComparisonSelection;
    right: ComparisonSelection;
    maxDrop: number | undefined;
  },
): Effect.Effect<number, Error, Requirements> {
  return Effect.gen(function* () {
    const parser = yield* CliArguments;
    const parsedResult = yield* Effect.try({
      try: () => parser.parse(argv, SHOW_CLI_OPTIONS),
      catch: (cause) => failure("parse arguments", cause),
    }).pipe(Effect.result);
    if (Result.isFailure(parsedResult)) return yield* usage(reason(parsedResult.failure.cause));
    const parsed = parsedResult.success;
    if (parsed.values.help === true) {
      yield* write("stdout", SHOW_HELP);
      return 0;
    }
    const values = parsed.values;
    const text = (flag: keyof typeof SHOW_CLI_OPTIONS): string | undefined => {
      const value = values[flag];
      return typeof value === "string" ? value : undefined;
    };
    const record = text("record");
    const pricingFile = text("reprice");
    const outputFile = text("output");
    const continuation = text("continuation");
    const keys = Array.isArray(values.key) ? values.key : undefined;
    const json = values.json === true;
    const explain = values.explain === true;
    const full = values.full === true;
    const reference = values.reference === true;
    const includeHistory = values["include-history"] === true;
    const outcomeResult =
      values.outcome === undefined
        ? undefined
        : Schema.decodeUnknownResult(ExecutionTraceOutcomeSchema)(values.outcome);
    if (outcomeResult !== undefined && Result.isFailure(outcomeResult))
      return yield* usage("--outcome accepts completed, rejected, failed, or cancelled.");
    const readOptions = {
      includeHistory: includeHistory || reference,
      full,
      continuation,
      trace: text("trace"),
      from: text("from"),
      keys,
      actor: text("actor"),
      type: text("type"),
      outcome: outcomeResult?.success,
      evalIdPrefix: text("eval"),
    };
    const selectionResult = yield* Effect.try({
      try: () => {
        const address = parseInspectionAddress(parsed.positionals);
        const kind = inspectionSelection(address, { record: record !== undefined });
        const problem = inspectionFlagProblem(address, kind, values);
        if (problem !== undefined) throw new Error(problem);
        return { address, kind, operations: inspectionOperations(address, kind, readOptions) };
      },
      catch: (cause) => failure("parse address", cause),
    }).pipe(Effect.result);
    if (Result.isFailure(selectionResult)) return yield* usage(reason(selectionResult.failure.cause));
    const { address, kind } = selectionResult.success;
    const locator = address.locator;
    const experimentIds = decodeExperimentIds(address.experimentIds);
    const all = values.all === true;
    const history = readOptions.includeHistory ? { includeHistory: true } : {};
    const compare = comparison !== undefined;
    const facts = yield* Effect.flatMap(CliInvocationFacts, ({ facts }) => facts).pipe(
      Effect.mapError((cause) => failure("read invocation facts", cause)),
    );
    const inspectionSource =
      record === undefined ? operationalInspectionSource(facts.cwd) : externalInspectionSource(facts.cwd, record);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const current = kind === "current" && !compare;
        const selectedExperimentIds =
          comparison === undefined
            ? experimentIds
            : [...new Set([...comparison.left.experimentIds, ...comparison.right.experimentIds])];
        const localSelection =
          (address.runs || selectedExperimentIds.length > 0) &&
          !includeHistory &&
          record === undefined &&
          existsSync(resolve(facts.cwd, "niceeval.config.ts"));
        const currentExperimentRead = localSelection && selectedExperimentIds.length > 0;
        const prepare =
          current || localSelection
            ? Effect.gen(function* () {
                const project = yield* ProjectConfiguration;
                const config = yield* project.load(facts.cwd).pipe(
                  Effect.mapError(
                    (cause) =>
                      new CurrentTargetUnavailable({
                        code: "current-target-unavailable",
                        reason: String(cause),
                        cause: normalizeExperimentHostCause(cause),
                      }),
                  ),
                );
                if (address.runs) return yield* openDeclaredRunsSource({ cwd: facts.cwd, config });
                return yield* openCurrentProjectSource({
                  cwd: facts.cwd,
                  config,
                  ...(currentExperimentRead ? { experimentIds: selectedExperimentIds } : {}),
                });
              })
            : openInspectionSource(inspectionSource);
        const opened = yield* prepare.pipe(Effect.mapError((cause) => failure("open Record source", cause)));
        if (!json && !explain && opened.archiveSource !== undefined)
          yield* write("stdout", `${opened.archiveSource}\n`);
        const selectedDocuments: InspectionDocument[] = [];
        const select = <A>(operation: InspectionOperationId, evaluate: () => A): Effect.Effect<A, Error, CliOutput> =>
          Effect.try({
            try: () => {
              const document = evaluate();
              if (document !== null && typeof document === "object" && "outcome" in document)
                selectedDocuments.push(document as InspectionDocument);
              return document;
            },
            catch: (cause) => failure(`execute ${operation}`, cause, json ? INSPECTION_FAILURE_EXIT_CODE : 1),
          }).pipe(
            Effect.tapError((error) => (!json ? Effect.void : writeJson(inspectionFailureDocument(error, operation)))),
          );
        const project = <A>(operation: string, evaluate: () => A): Effect.Effect<A, Error> =>
          Effect.try({
            try: evaluate,
            catch: (cause) => failure(`project ${operation} result`, cause),
          });
        const withRecord = (document: InspectionDocument): InspectionDocument => {
          if (document.outcome !== "success") return document;
          const links = [...document.links];
          if (document.operation === "attempt.reprice" && document.repricing.continuation !== undefined)
            links.unshift({
              rel: "next-page",
              command: showCommand(address, {
                reprice: pricingFile,
                continuation: document.repricing.continuation,
              }),
            });
          return {
            ...document,
            links:
              record === undefined
                ? links
                : links.map((link) => ({ ...link, command: withRecordFlag(link.command, record) })),
          };
        };
        const writeJson = (document: InspectionDocument) => {
          const encoded = canonicalInspectionJson(withRecord(document));
          return Result.isFailure(encoded)
            ? Effect.fail(
                failure(
                  "encode result",
                  new InspectionOperationError({
                    code: "inspection-result-invalid",
                    operation: document.operation!,
                    reason: encoded.failure.reason,
                  }),
                ),
              )
            : write("stdout", encoded.success);
        };
        const writeText = (body: string) => {
          const homepage = kind === "attempt";
          function documentsForLinks() {
            if (kind === "assertions" || kind === "assertion")
              return selectedDocuments.filter(
                (document) =>
                  document.operation === "attempt.assertions" || document.operation === "attempt.assertion.detail",
              );
            if (homepage) return selectedDocuments.filter((document) => document.operation === "attempt.get");
            return selectedDocuments;
          }
          const links = documentsForLinks().flatMap((document) => {
            const linked = withRecord(document);
            if (linked.outcome !== "success") return [];
            return linked.links.filter(
              (link) => !homepage || ["execution", "diff", "source", "timing", "usage"].includes(link.rel),
            );
          });
          const preferred: string[] = [];
          const attempt = selectedDocuments.find(
            (document) => document.outcome === "success" && document.operation === "attempt.get",
          );
          if (homepage && attempt?.outcome === "success" && attempt.operation === "attempt.get") {
            const cause = attempt.attempt.verdictCauses?.items[0] ?? attempt.attempt.failedGates?.items[0];
            if (cause !== undefined)
              preferred.push(showCommand({ locator, id: cause.entryId }, { full: true, record }));
            preferred.push(
              showCommand({ locator, aspect: "assertions" }, { record }),
              showCommand({ locator, aspect: "execution" }, { record }),
            );
          }
          const trace = selectedDocuments.find(
            (document) => document.outcome === "success" && document.operation === "attempt.trace",
          );
          if (trace?.outcome === "success" && trace.operation === "attempt.trace")
            for (const command of trace.trace.commands.items)
              if (!(command.outcome.kind === "exited" && command.outcome.exitCode === 0))
                preferred.push(showCommand({ locator, id: command.commandId }, { record }));
          const orderedLinks = [...links].sort((left, right) => {
            function rank(rel: string): number {
              if (rel === "next-page") return 0;
              if (kind === "keys" && rel === "execution-item") return 1;
              return rel === "assertion" || rel === "file-change" ? 1 : 2;
            }
            return rank(left.rel) - rank(right.rel);
          });
          const nextTracePages =
            trace === undefined
              ? []
              : orderedLinks.filter((link) => link.rel === "next-page").map((link) => link.command);
          const commands = [...new Set([...nextTracePages, ...preferred, ...orderedLinks.map((link) => link.command)])];
          const sameRead =
            comparison === undefined
              ? showCommand(address, {
                  trace: readOptions.trace,
                  from: readOptions.from,
                  actor: readOptions.actor,
                  type: readOptions.type,
                  outcome: readOptions.outcome,
                  eval: readOptions.evalIdPrefix,
                  key: keys,
                  reprice: pricingFile,
                  reference,
                  "include-history": includeHistory,
                  full,
                  continuation,
                  record,
                  json: true,
                })
              : compareCommand(comparison.left, comparison.right, { "max-drop": comparison.maxDrop, json: true });
          const nextLines =
            commands.length <= 3 ? commands : [...commands.slice(0, 2), `+${commands.length - 2} more: ${sameRead}`];
          const next =
            nextLines.length === 0 ? "" : `\nNext\n${nextLines.map((command) => `  ${command}`).join("\n")}\n`;
          // View has no page for a comparison, a moved Record, or a repriced read.
          const view =
            comparison !== undefined || record !== undefined || pricingFile !== undefined
              ? undefined
              : viewCommand(address);
          return write("stdout", body + (view === undefined ? "" : `\nOpen: ${view}\n`) + next);
        };
        const byteOffset =
          continuation === undefined || !continuesByOffset(kind)
            ? undefined
            : yield* Effect.try({
                try: () =>
                  inspectionByteOffset(continuation, {
                    cutoff: opened.cutoff().identity,
                    source: opened.kind,
                    locator: locator!,
                    id: address.id ?? "artifacts",
                  }),
                catch: () =>
                  failure(
                    "read continuation",
                    new InspectionOperationError({
                      code: "restart-required",
                      operation: selectionResult.success.operations[0]!.kind,
                      reason: "Continuation does not match this object and cutoff; restart from the first page.",
                    }),
                    json ? INSPECTION_FAILURE_EXIT_CODE : 1,
                  ),
              }).pipe(Effect.tapError((error) => (json ? writeJson(inspectionFailureDocument(error)) : Effect.void)));
        const pricing =
          pricingFile === undefined
            ? undefined
            : yield* Effect.tryPromise({
                try: async () =>
                  Schema.decodeUnknownSync(InspectionRepricingInputSchema, { onExcessProperty: "error" })(
                    JSON.parse(await readFile(resolve(facts.cwd, pricingFile), "utf8")),
                  ),
                catch: (cause) => failure("read pricing", cause),
              });
        const addressed =
          pricing === undefined
            ? selectionResult.success.operations
            : inspectionOperations(address, kind, { ...readOptions, pricing });
        const operations =
          byteOffset === undefined ? addressed : addressed.map((operation) => atOffset(operation, byteOffset));
        if (explain) {
          for (const operation of operations) {
            const document = yield* Effect.try({
              try: () => explainInspectionOperation(opened, operation),
              catch: (cause) => failure("explain selection", cause),
            });
            yield* writeJson(document);
          }
          return 0;
        }
        const [saved] = operations;
        if (
          outputFile !== undefined &&
          (saved?.kind === "attempt.artifact" || saved?.kind === "attempt.assertion.image")
        ) {
          const subject = address.imageId === undefined ? "Attachment" : "Assertion image";
          const chunks: Uint8Array[] = [];
          let offset = 0;
          let expected: { byteLength: number; sha256: string } | undefined;
          const hash = new InspectionSha256();
          while (true) {
            const document = yield* select(saved.kind, () =>
              selectInspectionOperation(
                opened,
                saved.kind === "attempt.artifact"
                  ? { ...saved, offset, limit: InspectionArtifactLimits.maximumBytes }
                  : { ...saved, offset },
              ),
            );
            const page = "artifact" in document ? document.artifact : document.image;
            if (page.state !== "available") return yield* usage(`${subject} is ${page.state}.`);
            expected ??= page;
            if (page.offset !== offset || page.byteLength !== expected.byteLength || page.sha256 !== expected.sha256)
              return yield* usage(`${subject} metadata changed between pages.`);
            const bytes = decodeBase64Bytes(page.base64);
            chunks.push(bytes);
            hash.update(bytes);
            offset += bytes.byteLength;
            if (page.nextOffset === null) break;
            if (bytes.byteLength === 0 || page.nextOffset !== offset)
              return yield* usage(`Invalid ${subject.toLowerCase()} continuation.`);
          }
          if (offset !== expected.byteLength || hash.digestHex() !== expected.sha256)
            return yield* usage(`${subject} digest mismatch.`);
          yield* Effect.tryPromise({
            try: () => writeFile(resolve(facts.cwd, outputFile), Buffer.concat(chunks)),
            catch: (cause) => failure(`write ${subject.toLowerCase()}`, cause),
          });
          yield* writeText(`Saved ${address.imageId === undefined ? "attachment" : "image"} to ${outputFile}\n`);
          return 0;
        }
        if (json && !compare) {
          for (const operation of operations)
            yield* writeJson(yield* select(operation.kind, () => selectInspectionOperation(opened, operation)));
          return 0;
        }
        if (kind === "assertions" || kind === "assertion") {
          const selectedLocator = locator!;
          const details: AssertionDetailResult[] = [];
          const [operation] = operations;
          if (operation?.kind === "attempt.assertions") {
            const document = yield* select(operation.kind, () => selectInspectionOperation(opened, operation));
            for (const item of document.assertions) {
              if ("failure" in item) {
                const { code, reason, correction } = item.failure;
                return yield* Effect.fail(
                  failure(
                    "execute attempt.assertions",
                    new InspectionOperationError(
                      { code, operation: "attempt.assertions", reason },
                      { kind: "deadline", correction },
                    ),
                  ),
                );
              }
              details.push(item);
            }
          } else if (operation?.kind === "attempt.assertion.detail") {
            const document = yield* select(operation.kind, () => selectInspectionOperation(opened, operation));
            if ("fields" in document.assertion) {
              yield* writeText(renderAssertionPage(document.assertion));
              return 0;
            }
            details.push(document.assertion);
          }
          const { attempt } = yield* select("attempt.get", () =>
            selectInspectionOperation(opened, { kind: "attempt.get", locator: selectedLocator }),
          );
          const agentJudgeTraces = new Map<string, AgentJudgeTrace>();
          if (full)
            for (const detail of details) {
              const audit =
                "entry" in detail && "agentJudgeAudit" in detail.entry ? detail.entry.agentJudgeAudit : undefined;
              if (audit?.state !== "available" || agentJudgeTraces.has(audit.audit.trace.id)) continue;
              const reference = audit.audit.trace;
              const bytes = new Uint8Array(reference.byteLength);
              let offset = 0;
              while (true) {
                const document = yield* select("attempt.trace.detail", () =>
                  selectInspectionOperation(opened, {
                    kind: "attempt.trace.detail",
                    locator: selectedLocator,
                    selector: { kind: "execution-evidence", evidenceId: reference.id, offset, limit: 256 * 1024 },
                  }),
                );
                const page = document.detail;
                if (
                  page.kind !== "execution-evidence" ||
                  page.offset !== offset ||
                  page.targetByteLength !== reference.byteLength ||
                  page.targetSha256 !== reference.sha256
                )
                  throw new Error("Invalid Assertion Content page");
                const chunk = decodeBase64Bytes(page.base64);
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
                if (page.nextOffset === null) break;
                if (page.nextOffset !== offset || chunk.byteLength === 0)
                  throw new Error("Invalid Assertion Content continuation");
              }
              if (offset !== bytes.byteLength || new InspectionSha256().update(bytes).digestHex() !== reference.sha256)
                throw new Error("Invalid Assertion Content digest");
              agentJudgeTraces.set(
                reference.id,
                decodeAgentJudgeTrace(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))),
              );
            }
          yield* writeText(
            renderAssertions(selectedLocator, details, {
              full,
              unmet: values.unmet === true,
              agentJudgeTraces,
              summary: { kind: "available", verdict: attempt.verdict ?? "unavailable", score: attempt.score },
            }),
          );
          return 0;
        }
        if (comparison !== undefined) {
          const experiments = (side: ComparisonSelection) =>
            side.experimentIds.length === 0 ? undefined : side.experimentIds;
          const document = yield* select("runs.compare", () =>
            selectInspectionOperation(opened, {
              kind: "runs.compare",
              leftRunIds: comparison.left.runIds,
              rightRunIds: comparison.right.runIds,
              ...omitUndefined({
                leftExperimentIds: experiments(comparison.left),
                rightExperimentIds: experiments(comparison.right),
                maxDrop: comparison.maxDrop,
              }),
            }),
          );
          if (json) yield* writeJson(document);
          if (json && comparison.maxDrop === undefined) return 0;
          if (document.issues.length > 0)
            return yield* usage(`Comparison incomplete: ${document.issues.map((issue) => issue.code).join(", ")}.`);
          if (!json) {
            const attempts = new Map<string, ReturnType<typeof projectAttempt>>();
            for (const { locator } of [...document.comparison.left.members, ...document.comparison.right.members]) {
              if (attempts.has(locator)) continue;
              const attempt = yield* select("attempt.get", () =>
                selectInspectionOperation(opened, { kind: "attempt.get", locator }),
              );
              const usageDocument = yield* select("attempt.usage", () =>
                selectInspectionOperation(opened, { kind: "attempt.usage", locator }),
              );
              attempts.set(locator, yield* project("attempt.get", () => projectAttempt(attempt, usageDocument)));
            }
            yield* writeText(renderComparison(document.comparison, attempts));
          }
          const { gate } = document.comparison;
          if (gate === null || gate.outcome === "passed") return 0;
          yield* write("stderr", comparisonGateFailure(document.comparison));
          return gate.outcome === "regressed" ? 1 : INSUFFICIENT_EVIDENCE_EXIT_CODE;
        }
        if (kind === "current") {
          const document = yield* select("project.get", () =>
            selectInspectionOperation(opened, { kind: "project.get", ...history }),
          );
          if (reference) {
            const references = new Map<string, ReturnType<typeof selectInspectionAttemptSummary>>();
            for (const slot of document.project.plannedAttempts) {
              if (slot.state !== "gap" || slot.previous === null || references.has(slot.previous.locator)) continue;
              const locator = slot.previous.locator;
              const attempt = yield* select("attempt.get", () => selectInspectionAttemptSummary(opened, locator));
              references.set(locator, attempt);
            }
            yield* writeText(renderReferences(document.project, references));
            return 0;
          }
          // The presentation model only extracts already-closed aggregate fields.
          const view = yield* project("project.get", () =>
            projectOverview({ ...document, operation: "overview.get", overview: document.project }),
          );
          const next = currentProjectNextCommands(document.project);
          const navigation = next.length === 0 ? "" : `\nNext\n${next.map((command) => `  ${command}`).join("\n")}\n`;
          yield* write(
            "stdout",
            renderOverview(view, { all, source: { kind: "current", project: document.project } }) +
              "\nOpen: niceeval view\n" +
              navigation,
          );
          return 0;
        }
        if (kind === "attempt") {
          const document = yield* select("attempt.get", () =>
            selectInspectionOperation(opened, { kind: "attempt.get", locator: locator! }),
          );
          const attemptUsage = yield* select("attempt.usage", () =>
            selectInspectionOperation(opened, { kind: "attempt.usage", locator: locator! }),
          );
          const attemptView = yield* project("attempt.get", () => projectAttempt(document, attemptUsage));
          const state = document.attempt.sandboxState;
          const context = state.status === "known" ? state.context : null;
          const originState =
            context === null ? undefined : opened.readRunResource(attemptView.originRunId)?.sandboxState;
          const stateExecution =
            originState?.status === "known"
              ? originState.executions.find((item) => item.executionId === context?.executionId)
              : undefined;
          yield* writeText(
            renderAttempt(
              attemptView,
              context === null || stateExecution === undefined ? undefined : { context, execution: stateExecution },
              record,
            ),
          );
          return 0;
        }
        const rendered: string[] = [];
        for (const operation of operations) {
          const document = yield* select(operation.kind, () => selectInspectionOperation(opened, operation));
          rendered.push(
            yield* project(operation.kind, () =>
              renderDocument(document, {
                locator: locator ?? "",
                record,
                all,
                compact: values.compact === true,
                terminal: facts.stdout,
              }),
            ),
          );
        }
        if (currentExperimentRead) {
          const document = yield* select("project.get", () =>
            selectInspectionOperation(opened, { kind: "project.get", experimentIds }),
          );
          rendered.push(renderCurrentExperimentNeedsRun(document.project));
        }
        yield* writeText(rendered.join(""));
        return 0;
      }),
    );
  });
}

/** Text for the selections whose output is one operation result. */
function renderDocument(
  document: InspectionDocument,
  context: {
    readonly locator: string;
    readonly record: string | undefined;
    readonly all: boolean;
    readonly compact: boolean;
    readonly terminal: Parameters<typeof renderTiming>[1];
  },
): string {
  if (document.outcome !== "success") return "Inspection unavailable\n";
  const { locator } = context;
  switch (document.operation) {
    case "overview.get":
      return renderOverview(projectOverview(document), { all: context.all, source: { kind: "recorded" } });
    case "run.get":
      return renderRun(projectRun(document), { compact: context.compact });
    case "experiment.get":
      return renderExperiment(projectExperiment(document));
    case "experiments.assertions":
      return renderAssertionMatrix(document.matrix);
    case "attempt.sources":
      return renderSources(projectSources(document, locator));
    case "attempt.trace":
      return renderTrace(projectTrace(document, locator), context.record);
    case "attempt.trace.keys":
      return renderTraceKeys(document);
    case "attempt.trace.detail":
      return renderTraceDetail(projectTraceDetail(document, locator));
    case "attempt.timing":
      return renderTiming(projectTiming(document, locator), context.terminal);
    case "attempt.usage":
      return renderUsage(projectUsage(document, locator));
    case "attempt.diff":
      return renderDiff(projectDiff(document, locator));
    default:
      return renderAdditionalProjection(document);
  }
}

function reason(value: InspectionCliCause): string {
  switch (value._tag) {
    case "CurrentTargetUnavailable":
    case "InspectionSourceError":
    case "InspectionOperationError":
      return value.reason;
    case "InspectionIntegrityError":
    case "InspectionCodecFailure":
      return String(value);
    case "Error":
    case "Object":
    case "ThrownValue":
      return value.message;
    default:
      return value satisfies never;
  }
}

export const showCliCommand: CliCommandContribution<Requirements, Error> = Object.freeze({
  name: "show",
  summary: "inspect results in the terminal",
  options: SHOW_CLI_OPTIONS,
  run: runShow,
});

export const compareCliCommand: CliCommandContribution<Requirements, Error> = Object.freeze({
  name: "compare",
  summary: "compare two groups of Runs or Experiments",
  options: COMPARE_CLI_OPTIONS,
  run: (argv: readonly string[]) =>
    Effect.gen(function* () {
      const parser = yield* CliArguments;
      const separator = argv.indexOf("--");
      if (argv.includes("--help") || argv.includes("-h")) {
        yield* write("stdout", COMPARE_HELP);
        return 0;
      }
      if (separator < 1) return yield* usage(COMPARE_HELP);
      const left = yield* Effect.try({
        try: () => parser.parse(argv.slice(0, separator), COMPARE_CLI_OPTIONS),
        catch: (cause) => failure("parse compare", cause),
      });
      const right = yield* Effect.try({
        try: () => parser.parse(argv.slice(separator + 1), COMPARE_CLI_OPTIONS),
        catch: (cause) => failure("parse compare", cause),
      });
      if (!left.positionals.length || !right.positionals.length) return yield* usage(COMPARE_HELP);
      const sides = yield* Effect.try({
        try: () => ({
          left: parseComparisonSelection(left.positionals),
          right: parseComparisonSelection(right.positionals),
        }),
        catch: (cause) => failure("parse compare", cause),
      }).pipe(Effect.result);
      if (Result.isFailure(sides)) return yield* usage(reason(sides.failure.cause));
      const values = { ...left.values, ...right.values };
      const drop = values["max-drop"];
      if (drop !== undefined && (typeof drop !== "string" || !/^[0-9]+(\.[0-9]+)?$/.test(drop)))
        return yield* usage("--max-drop must be a non-negative number.");
      const maxDrop = drop === undefined ? undefined : Number(drop);
      return yield* runShow(values.json === true ? ["--json"] : [], {
        ...sides.success,
        maxDrop,
      });
    }),
});

function renderAdditionalProjection(document: InspectionDocument): string {
  if (document.outcome !== "success") return "Inspection unavailable\n";
  if (document.operation === "run.list") {
    const rows = document.runs.map((run) => `${run.runId}  ${run.state}`);
    const page = document.selection.truncated
      ? [`Showing ${document.selection.returnedRunCount} Runs on this page. More Runs are available.`]
      : [];
    return ["Runs", ...page, ...rows, ""].join("\n");
  }
  if (document.operation === "attempt.reprice")
    return `Repriced costs  ${document.repricing.total.amount ?? "unknown"} USD (${document.repricing.total.state})\nApplication  ${document.repricing.application.amount ?? "unknown"}\nJudge  ${document.repricing.judge.amount ?? "unknown"}\n`;
  if (document.operation === "attempt.artifacts") {
    const artifacts = document.artifacts;
    return `Artifacts  ${artifacts.state === "not-archived" ? "not archived" : artifacts.state}\n${artifacts.state !== "available" ? "" : artifacts.value.artifacts.map((artifact) => `${artifact.artifactId}  ${artifact.label}  ${artifact.mediaType}  ${artifact.byteLength} bytes`).join("\n")}\n`;
  }
  if (document.operation === "attempt.artifact") return renderArtifact(document.artifact);
  return "";
}
