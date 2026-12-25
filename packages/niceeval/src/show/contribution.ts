// @concord-file
// @concord-implements docs/feature/inspection/cli.md
import { inspectionByteOffset } from "../inspection/continuation.ts";
import { inspectionShellWord } from "../inspection/addressing.ts";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { InspectionRepricingInputSchema } from "../inspection/repricing.ts";
import { ArtifactIdSchema } from "../record/codec/identifiers.ts";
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
  type InspectionFactSource,
  type InspectionOperationFor,
  type InspectionSuccessDocumentFor,
} from "../inspection/index.ts";
import { selectInspectionAttemptSummary } from "../inspection/select.ts";
import { ExperimentIdSchema, RunIdSchema } from "../record/codec/identifiers.ts";
import { parseAttemptLocator } from "../attempt-locator.ts";
import { ProjectConfiguration } from "../cli/project-configuration.ts";
import { CurrentTargetUnavailable } from "../experiment/host/current.ts";
import { normalizeExperimentHostCause } from "../experiment/host/types.ts";
import { omitUndefined } from "../shared/omit-undefined.ts";
import { openCurrentProjectSource, openDeclaredRunsSource } from "../inspection/project-source.ts";
import {
  renderComparison,
  comparisonEvidenceNote,
  comparisonRegressions,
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

import { AssertionEntryIdSchema } from "../assertions/record/codec.ts";
import type { AssertionDetailResult } from "../inspection/assertion-result.ts";
import { canonicalInspectionJson } from "../inspection/canonical.ts";
import {
  INSPECTION_FAILURE_EXIT_CODE,
  inspectionFailureDocument,
  inspectionSourceFailureDetail,
} from "../inspection/cli/failure.ts";
import { explainInspectionOperation } from "../inspection/select.ts";
import { inspectionTraceSelector, parseInspectionAddress } from "../inspection/addressing.ts";
import {
  inspectionProtocolRegistry,
  type InspectionDocument,
  type InspectionOperation,
  type InspectionOperationId,
} from "../inspection/protocol.ts";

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
} satisfies Readonly<Record<string, CliOptionDefinition>>);
export const COMPARE_CLI_OPTIONS = Object.freeze({
  json: option({ type: "boolean", help: help("Print Inspection documents as JSON Lines.") }),
  mode: option({ type: "string", help: help("Comparison mode: paired (default), side-by-side, or exact.") }),
  "max-regressions": option({ type: "string", help: help("Maximum allowed regressions; paired or exact mode.") }),
  help: option({ type: "boolean", short: "h", help: help("Print compare help.") }),
} satisfies Readonly<Record<string, CliOptionDefinition>>);
const SHOW_HELP = `niceeval show — inspect results in the terminal

Usage:
  niceeval show [@<locator> | exp:<id>... | run:<id>... | runs] [<aspect>] [<ID>]
  niceeval show @<locator> ae_<id> image <image-id> --output <file>
  niceeval show @<locator> art_<id> [--output <file>]
  niceeval show [<address>] [--record <file>] [--json] [--explain]
  niceeval show --reference
  niceeval show runs [--include-history]
  niceeval show exp:<id> [assertions] [--include-history]
  niceeval show --record <file> [--include-history]

Attempt aspects: assertions, source, execution, timing, usage, diff, artifacts.
Stable IDs may replace the aspect: ae_, fc_, art_, and execution IDs.
Experiment aspect: assertions [--eval <prefix>].
Execution: --trace <trace-id> [--from <eventId>], --actor <id>, --type <type>, --outcome <outcome>, --continuation <token>.
Execution keys: niceeval show @<locator> execution keys --trace <trace-id> [--key <key>]... [--continuation <token>].
Usage: --reprice <file>. Assertions: --unmet. Assertion ID: --full. Run: --compact.
`;
const COMPARE_HELP = `niceeval compare <object>... -- <object>... [--mode paired|side-by-side|exact] [--max-regressions <n>] [--json]

Objects: run:<id>, a bare Run ID, or exp:<id> for the results that show exp:<id> selects.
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

interface ComparisonSelection {
  readonly runIds: readonly Schema.Schema.Type<typeof RunIdSchema>[];
  readonly experimentIds: readonly Schema.Schema.Type<typeof ExperimentIdSchema>[];
}

function comparisonAddress({ runIds, experimentIds }: ComparisonSelection): readonly string[] {
  return [...runIds.map((id) => `run:${id}`), ...experimentIds.map((id) => `exp:${id}`)];
}

function parseComparisonSelection(positionals: readonly string[]): ComparisonSelection | string {
  const experiments = positionals.filter((value) => value.startsWith("exp:"));
  const runIds = parseRunIds(
    positionals.filter((value) => !value.startsWith("exp:")).map((value) => value.replace(/^run:/, "")),
  );
  if (typeof runIds === "string") return runIds;
  const experimentIds = parseExperimentIds(experiments.map((value) => value.slice("exp:".length)));
  if (typeof experimentIds === "string") return experimentIds;
  return { runIds, experimentIds };
}

function runShow(
  argv: readonly string[],
  comparison?: {
    left: ComparisonSelection;
    right: ComparisonSelection;
    mode: "paired" | "exact" | "side-by-side";
    maxRegressions: number | undefined;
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
    const executionKeys =
      parsed.positionals[0]?.startsWith("@") === true &&
      parsed.positionals[1] === "execution" &&
      parsed.positionals[2] === "keys" &&
      parsed.positionals.length === 3;
    const addressResult = yield* Effect.try({
      try: () => parseInspectionAddress(executionKeys ? parsed.positionals.slice(0, 2) : parsed.positionals),
      catch: (cause) => failure("parse address", cause),
    }).pipe(Effect.result);
    if (Result.isFailure(addressResult)) return yield* usage(reason(addressResult.failure.cause));
    const address = addressResult.success;
    const locator = address.locator;
    const decodedLocator = locator === undefined ? undefined : parseAttemptLocator(locator);
    if (decodedLocator !== undefined && !decodedLocator.valid)
      return yield* usage(`Expected a canonical @<locator>; received ${JSON.stringify(locator)}.`);
    const runIds = parseRunIds([...address.runIds]);
    const experimentIds = parseExperimentIds([...address.experimentIds]);
    if (typeof runIds === "string") return yield* usage(runIds);
    if (typeof experimentIds === "string") return yield* usage(experimentIds);
    const json = parsed.values.json === true;
    const explain = parsed.values.explain === true;
    const assertions = address.aspect === "assertions";
    const source = address.aspect === "source";
    const execution = address.aspect === "execution";
    const timing = address.aspect === "timing";
    const showUsage = address.aspect === "usage";
    const diff = address.aspect === "diff";
    const artifacts = address.aspect === "artifacts";
    const runs = address.runs;
    const entryResult =
      assertions && address.id !== undefined
        ? Schema.decodeUnknownResult(AssertionEntryIdSchema)(address.id)
        : undefined;
    if (entryResult !== undefined && Result.isFailure(entryResult)) return yield* usage("Invalid Assertion ID.");
    const entryId = entryResult?.success;
    const full = parsed.values.full === true;
    const unmet = parsed.values.unmet === true;
    const compact = parsed.values.compact === true;
    const reference = parsed.values.reference === true;
    const includeHistory = parsed.values["include-history"] === true;
    const history = includeHistory || reference ? { includeHistory: true } : {};
    const artifactId = artifacts ? address.id : undefined;
    const imageId = address.imageId;
    const outputFile = typeof parsed.values.output === "string" ? parsed.values.output : undefined;
    const pricingFile = typeof parsed.values.reprice === "string" ? parsed.values.reprice : undefined;
    const changeId = diff ? address.id : undefined;
    const all = parsed.values.all === true;
    const expand = execution ? address.id : undefined;
    const traceId = typeof parsed.values.trace === "string" ? parsed.values.trace : undefined;
    const fromEventId = typeof parsed.values.from === "string" ? parsed.values.from : undefined;
    const keys = Array.isArray(parsed.values.key) ? parsed.values.key : undefined;
    const actorId = typeof parsed.values.actor === "string" ? parsed.values.actor : undefined;
    const eventType = typeof parsed.values.type === "string" ? parsed.values.type : undefined;
    const outcomeResult =
      typeof parsed.values.outcome === "string"
        ? Schema.decodeUnknownResult(ExecutionTraceOutcomeSchema)(parsed.values.outcome)
        : undefined;
    if (outcomeResult !== undefined && Result.isFailure(outcomeResult))
      return yield* usage("--outcome accepts completed, rejected, failed, or cancelled.");
    const outcome = outcomeResult?.success;
    const continuation = typeof parsed.values.continuation === "string" ? parsed.values.continuation : undefined;
    const matrix = assertions && experimentIds.length > 0;
    const evalIdPrefix = typeof parsed.values.eval === "string" ? parsed.values.eval : undefined;
    if (full && entryId === undefined) return yield* usage("--full requires an ae_ Assertion ID.");
    if (unmet && (!assertions || matrix || entryId !== undefined || json))
      return yield* usage("--unmet requires @<locator> assertions (text output).");
    if (compact && (runIds.length === 0 || json)) return yield* usage("--compact requires run:<id> (text output).");
    if (pricingFile !== undefined && !showUsage) return yield* usage("--reprice requires usage.");
    if (executionKeys && traceId === undefined) return yield* usage("Execution keys requires --trace.");
    if (traceId !== undefined && (!execution || expand !== undefined))
      return yield* usage("--trace requires an execution outline or execution keys.");
    if (fromEventId !== undefined && (!execution || executionKeys || expand !== undefined || traceId === undefined))
      return yield* usage("--from requires an execution outline with --trace.");
    if (keys !== undefined && !executionKeys) return yield* usage("--key requires execution keys.");
    if (
      (actorId !== undefined || eventType !== undefined || outcome !== undefined) &&
      (!execution || executionKeys || expand !== undefined)
    )
      return yield* usage("--actor, --type, and --outcome require execution.");
    if (
      continuation !== undefined &&
      expand !== undefined &&
      !expand.startsWith("ev_") &&
      !/^[a-f0-9]{64}$/u.test(expand)
    )
      return yield* usage("--continuation requires execution evidence, artifacts, or a paged outline.");
    if (
      continuation !== undefined &&
      !execution &&
      !timing &&
      !runs &&
      !artifacts &&
      !diff &&
      !showUsage &&
      entryId === undefined &&
      !matrix &&
      experimentIds.length !== 1
    )
      return yield* usage("--continuation requires a paged selection.");
    const continuationInput = continuation === undefined ? {} : { continuation };
    const keysOperation: InspectionOperationFor<"attempt.trace.keys"> | undefined =
      executionKeys && decodedLocator?.valid === true && traceId !== undefined
        ? {
            kind: "attempt.trace.keys",
            locator: decodedLocator.locator,
            traceId,
            ...(keys === undefined ? {} : { keys }),
            ...continuationInput,
          }
        : undefined;
    if (evalIdPrefix !== undefined && !matrix) return yield* usage("--eval requires exp:<id> assertions.");
    if (imageId !== undefined && (outputFile === undefined || json || full || explain))
      return yield* usage("An Assertion image requires --output; --json, --explain, and --full are not accepted.");
    if (outputFile !== undefined && imageId === undefined && artifactId === undefined)
      return yield* usage("--output requires an attachment ID or an Assertion image address.");
    if (artifactId !== undefined && outputFile !== undefined && (json || explain || continuation !== undefined))
      return yield* usage(
        "--output writes the whole attachment; --json, --explain, and --continuation are not accepted.",
      );
    if (all && (explain || json || locator !== undefined || runIds.length > 0 || experimentIds.length > 0 || runs))
      return yield* usage("--all applies only to the text Results overview.");
    if (
      reference &&
      (locator !== undefined ||
        runIds.length > 0 ||
        experimentIds.length > 0 ||
        runs ||
        parsed.values.record !== undefined)
    )
      return yield* usage("--reference requires the current project without a result address or --record.");
    if (
      includeHistory &&
      (reference ||
        locator !== undefined ||
        runIds.length > 0 ||
        (!runs && experimentIds.length === 0 && parsed.values.record === undefined))
    )
      return yield* usage("--include-history requires runs, exp:<id>, or an external Record overview.");
    const compare = comparison !== undefined;
    const mode = comparison?.mode ?? "paired";
    const maxRegressions = comparison?.maxRegressions;
    const facts = yield* Effect.flatMap(CliInvocationFacts, ({ facts }) => facts).pipe(
      Effect.mapError((cause) => failure("read invocation facts", cause)),
    );
    const inspectionSource =
      typeof parsed.values.record === "string"
        ? externalInspectionSource(facts.cwd, parsed.values.record)
        : operationalInspectionSource(facts.cwd);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const current =
          !runs &&
          !compare &&
          decodedLocator === undefined &&
          runIds.length === 0 &&
          experimentIds.length === 0 &&
          typeof parsed.values.record !== "string";
        const selectedExperimentIds =
          comparison === undefined
            ? experimentIds
            : [...new Set([...comparison.left.experimentIds, ...comparison.right.experimentIds])];
        const localSelection =
          (runs || selectedExperimentIds.length > 0) &&
          !includeHistory &&
          typeof parsed.values.record !== "string" &&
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
                if (runs) return yield* openDeclaredRunsSource({ cwd: facts.cwd, config });
                return yield* openCurrentProjectSource({
                  cwd: facts.cwd,
                  config,
                  ...(currentExperimentRead ? { experimentIds: selectedExperimentIds } : {}),
                });
              })
            : openInspectionSource(inspectionSource);
        const opened = yield* prepare.pipe(Effect.mapError((cause) => failure("open Record source", cause)));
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
          if (document.operation === "attempt.reprice" && document.repricing.continuation !== undefined) {
            links.unshift({
              rel: "next-page",
              command: `niceeval show ${decodedLocator!.locator} usage --reprice ${inspectionShellWord(pricingFile!)} --continuation ${document.repricing.continuation}`,
            });
          }
          return {
            ...document,
            links:
              typeof parsed.values.record !== "string"
                ? links
                : links.map((link) => ({
                    ...link,
                    command: `${link.command} --record ${inspectionShellWord(parsed.values.record as string)}`,
                  })),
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
        const writeText = (text: string) => {
          const homepage = locator !== undefined && address.aspect === undefined;
          function documentsForLinks() {
            if (assertions && locator !== undefined)
              return selectedDocuments.filter(
                (document) =>
                  document.operation === "attempt.assertions" || document.operation === "attempt.assertion.detail",
              );
            if (homepage) return selectedDocuments.filter((document) => document.operation === "attempt.get");
            return selectedDocuments;
          }
          const documents = documentsForLinks();
          const links = documents.flatMap((document) =>
            document.outcome === "success"
              ? (withRecord(document) as typeof document).links.filter(
                  (link) => !homepage || ["execution", "diff", "source", "timing", "usage"].includes(link.rel),
                )
              : [],
          );
          const recordFlag =
            typeof parsed.values.record === "string" ? ` --record ${inspectionShellWord(parsed.values.record)}` : "";
          const preferred: string[] = [];
          const attempt = selectedDocuments.find(
            (document) => document.outcome === "success" && document.operation === "attempt.get",
          );
          if (homepage && attempt?.outcome === "success" && attempt.operation === "attempt.get") {
            const cause = attempt.attempt.verdictCauses?.items[0] ?? attempt.attempt.failedGates?.items[0];
            if (cause !== undefined) preferred.push(`niceeval show ${locator} ${cause.entryId} --full${recordFlag}`);
            preferred.push(
              `niceeval show ${locator} assertions${recordFlag}`,
              `niceeval show ${locator} execution${recordFlag}`,
            );
          }
          const trace = selectedDocuments.find(
            (document) => document.outcome === "success" && document.operation === "attempt.trace",
          );
          if (trace?.outcome === "success" && trace.operation === "attempt.trace")
            for (const command of trace.trace.commands.items)
              if (!(command.outcome.kind === "exited" && command.outcome.exitCode === 0))
                preferred.push(`niceeval show ${locator} ${command.commandId}${recordFlag}`);
          const orderedLinks = [...links].sort((left, right) => {
            function rank(rel: string): number {
              if (rel === "next-page") return 0;
              if (executionKeys && rel === "execution-item") return 1;
              return rel === "assertion" || rel === "file-change" ? 1 : 2;
            }
            return rank(left.rel) - rank(right.rel);
          });
          const nextTracePages =
            trace === undefined
              ? []
              : orderedLinks.filter((link) => link.rel === "next-page").map((link) => link.command);
          const commands = [...new Set([...nextTracePages, ...preferred, ...orderedLinks.map((link) => link.command)])];
          const viewAddress = imageId === undefined ? parsed.positionals : [locator!, entryId!];
          const flags = ["trace", "from", "actor", "type", "continuation", "reprice", "eval"].flatMap((flag) => {
            const value = parsed.values[flag];
            return typeof value === "string" ? [`--${flag}`, value] : [];
          });
          for (const key of keys ?? []) flags.push("--key", key);
          if (full) flags.push("--full");
          if (comparison !== undefined) flags.push("--mode", mode);
          const readAddress =
            comparison === undefined
              ? viewAddress
              : [...comparisonAddress(comparison.left), "--", ...comparisonAddress(comparison.right)];
          const current = `niceeval ${comparison === undefined ? "show" : "compare"}${readAddress.length === 0 ? "" : " " + readAddress.map(inspectionShellWord).join(" ")}${flags.length === 0 ? "" : " " + flags.map(inspectionShellWord).join(" ")}${recordFlag}`;
          const nextLines =
            commands.length <= 3
              ? commands
              : [...commands.slice(0, 2), `+${commands.length - 2} more: ${current} --json`];
          const next =
            nextLines.length === 0 ? "" : `\nNext\n${nextLines.map((command) => `  ${command}`).join("\n")}\n`;
          const open =
            comparison !== undefined || typeof parsed.values.record === "string"
              ? ""
              : `\nOpen: niceeval view${viewAddress.length === 0 ? "" : " " + viewAddress.map(inspectionShellWord).join(" ")}\n`;
          return write("stdout", text + open + next);
        };
        const byteOffset =
          continuation === undefined || (expand === undefined && !artifacts)
            ? undefined
            : yield* Effect.try({
                try: () =>
                  inspectionByteOffset(continuation, {
                    cutoff: opened.cutoff().identity,
                    source: opened.kind,
                    locator: decodedLocator!.locator,
                    id: expand ?? artifactId ?? "artifacts",
                  }),
                catch: () =>
                  failure(
                    "read continuation",
                    new InspectionOperationError({
                      code: "restart-required",
                      operation: continuationOperation(),
                      reason: "Continuation does not match this object and cutoff; restart from the first page.",
                    }),
                    json ? INSPECTION_FAILURE_EXIT_CODE : 1,
                  ),
              }).pipe(Effect.tapError((error) => (json ? writeJson(inspectionFailureDocument(error)) : Effect.void)));
        function continuationOperation(): InspectionOperationId {
          if (!artifacts) return "attempt.trace.detail";
          return artifactId === undefined ? "attempt.artifacts" : "attempt.artifact";
        }
        if (explain) {
          const selectedLocator = decodedLocator?.locator;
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
          function explainedOperations(): readonly InspectionOperation[] {
            if (keysOperation !== undefined) return [keysOperation];
            if (pricing !== undefined)
              return [{ kind: "attempt.reprice", locator: selectedLocator!, pricing, ...continuationInput }];
            if (expand !== undefined)
              return [
                Schema.decodeUnknownSync(inspectionProtocolRegistry["attempt.trace.detail"].request)({
                  kind: "attempt.trace.detail",
                  locator: selectedLocator!,
                  selector: inspectionTraceSelector(expand, byteOffset),
                }),
              ];
            if (runs) return [{ kind: "run.list", ...history, ...continuationInput }];
            if (artifacts)
              return [
                {
                  kind: artifactId === undefined ? "attempt.artifacts" : "attempt.artifact",
                  locator: selectedLocator!,
                  ...(artifactId === undefined
                    ? {}
                    : { artifactId: Schema.decodeUnknownSync(ArtifactIdSchema)(artifactId) }),
                } as InspectionOperation,
              ];
            // Narrow decoded CLI selection before constructing an internal operation.
            if (typeof runIds !== "string" && runIds.length > 0) return showOperations({ kind: "runs", runIds });
            if (typeof experimentIds !== "string" && experimentIds.length > 0)
              return showOperations(
                address.aspect === "assertions"
                  ? { kind: "assertion-matrix", experimentIds, evalIdPrefix, continuation, ...history }
                  : { kind: "experiments", experimentIds, continuation, ...history },
              );
            if (selectedLocator === undefined) return showOperations({ kind: "overview", current, ...history });
            switch (address.aspect) {
              case "assertions":
                return showOperations({
                  kind: "attempt",
                  locator: selectedLocator,
                  slice: "assertions",
                  entryId,
                  projection: full ? "full" : "compact",
                  continuation,
                });
              case "execution":
                return showOperations({
                  kind: "attempt",
                  locator: selectedLocator,
                  slice: "execution",
                  traceId,
                  fromEventId,
                  actorId,
                  eventType,
                  outcome,
                  continuation,
                });
              case "diff":
                return showOperations({
                  kind: "attempt",
                  locator: selectedLocator,
                  slice: "diff",
                  changeId,
                  continuation,
                });
              case "source":
              case "timing":
              case "usage":
                return showOperations({
                  kind: "attempt",
                  locator: selectedLocator,
                  slice: address.aspect,
                  continuation,
                });
              default:
                return showOperations({ kind: "attempt", locator: selectedLocator, slice: "summary" });
            }
          }
          const operations = explainedOperations();
          for (const operation of operations) {
            const document = yield* Effect.try({
              try: () => explainInspectionOperation(opened, operation),
              catch: (cause) => failure("explain selection", cause),
            });
            yield* writeJson(document);
          }
          return 0;
        }
        if (keysOperation !== undefined) {
          const document = yield* select("attempt.trace.keys", () => selectInspectionOperation(opened, keysOperation));
          if (json) yield* writeJson(document);
          else yield* writeText(renderTraceKeys(document));
          return 0;
        }
        if (runs || artifacts || pricingFile !== undefined || imageId !== undefined) {
          const selectedLocator = decodedLocator?.locator;
          if (outputFile !== undefined) {
            const subject = imageId === undefined ? "Attachment" : "Assertion image";
            const chunks: Uint8Array[] = [];
            let offset = 0;
            let expected: { byteLength: number; sha256: string } | undefined;
            const hash = new InspectionSha256();
            while (true) {
              const page =
                imageId === undefined
                  ? (yield* select("attempt.artifact", () =>
                      selectInspectionOperation(opened, {
                        kind: "attempt.artifact",
                        locator: selectedLocator!,
                        artifactId: Schema.decodeUnknownSync(ArtifactIdSchema)(artifactId),
                        offset,
                        limit: InspectionArtifactLimits.maximumBytes,
                      }),
                    )).artifact
                  : (yield* select("attempt.assertion.image", () =>
                      selectInspectionOperation(opened, {
                        kind: "attempt.assertion.image",
                        locator: selectedLocator!,
                        entryId: entryId!,
                        imageId,
                        offset,
                      }),
                    )).image;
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
            yield* writeText(`Saved ${imageId === undefined ? "attachment" : "image"} to ${outputFile}\n`);
            return 0;
          }
          function* additionalOperation() {
            if (runs) return { kind: "run.list" as const, ...history, ...continuationInput };
            if (artifacts) {
              if (artifactId === undefined)
                return {
                  kind: "attempt.artifacts" as const,
                  locator: selectedLocator!,
                  ...(byteOffset === undefined ? {} : { offset: byteOffset }),
                };
              return {
                kind: "attempt.artifact" as const,
                locator: selectedLocator!,
                ...(byteOffset === undefined ? {} : { offset: byteOffset }),
                artifactId: yield* Effect.try({
                  try: () => Schema.decodeUnknownSync(ArtifactIdSchema)(artifactId),
                  catch: (cause) => failure("decode artifact", cause),
                }),
              };
            }
            return {
              kind: "attempt.reprice" as const,
              locator: selectedLocator!,
              ...continuationInput,
              pricing: yield* Effect.tryPromise({
                try: async () =>
                  Schema.decodeUnknownSync(InspectionRepricingInputSchema, { onExcessProperty: "error" })(
                    JSON.parse(await readFile(resolve(facts.cwd, pricingFile!), "utf8")),
                  ),
                catch: (cause) => failure("read pricing", cause),
              }),
            };
          }
          const operation: InspectionOperation = yield* additionalOperation();
          const document = yield* select(operation.kind, () => selectInspectionOperation(opened, operation));
          if (json) yield* writeJson(document);
          else yield* writeText(renderAdditionalProjection(document));
          return 0;
        }
        if (matrix) {
          const document = yield* select("experiments.assertions", () =>
            selectInspectionOperation(opened, {
              kind: "experiments.assertions",
              ...history,
              experimentIds,
              ...(evalIdPrefix === undefined ? {} : { evalIdPrefix }),
              ...continuationInput,
            }),
          );
          if (json) yield* writeJson(document);
          else yield* writeText(renderAssertionMatrix(document.matrix));
          return 0;
        }
        if (json && !compare) {
          const selectedLocator = decodedLocator?.locator;
          function selectedSlice(): "source" | "timing" | "usage" | "summary" {
            if (source) return "source";
            if (timing) return "timing";
            if (showUsage) return "usage";
            return "summary";
          }
          const selectedOperations = () => {
            if (runIds.length > 0) return showOperations({ kind: "runs", runIds });
            if (experimentIds.length > 0)
              return showOperations({ kind: "experiments", experimentIds, continuation, ...history });
            if (selectedLocator === undefined) return showOperations({ kind: "overview", current, ...history });
            if (assertions)
              return showOperations({
                kind: "attempt",
                locator: selectedLocator,
                slice: "assertions",
                entryId,
                projection: full ? "full" : "compact",
                continuation,
              });
            if (execution)
              return showOperations({
                kind: "attempt",
                locator: selectedLocator,
                slice: "execution",
                traceId,
                fromEventId,
                actorId,
                eventType,
                outcome,
                continuation,
              });
            if (diff)
              return showOperations({
                kind: "attempt",
                locator: selectedLocator,
                slice: "diff",
                changeId,
                continuation,
              });
            return showOperations({ kind: "attempt", locator: selectedLocator, slice: selectedSlice(), continuation });
          };
          const operations = selectedOperations();
          for (const operation of operations) {
            const document = yield* select(
              execution && expand !== undefined ? "attempt.trace.detail" : operation.kind,
              () =>
                execution && expand !== undefined
                  ? selectTraceDetailByStableId(opened, selectedLocator!, expand, byteOffset)
                  : selectInspectionOperation(opened, operation),
            );
            yield* writeJson(document);
          }
          return 0;
        }
        if (assertions) {
          const selectedLocator = decodedLocator!.locator;
          const details: AssertionDetailResult[] = [];
          if (entryId === undefined) {
            const document = yield* select("attempt.assertions", () =>
              selectInspectionOperation(opened, {
                kind: "attempt.assertions",
                locator: selectedLocator,
                projection: "compact",
              }),
            );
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
          } else {
            const document = yield* select("attempt.assertion.detail", () =>
              selectInspectionOperation(opened, {
                kind: "attempt.assertion.detail",
                locator: selectedLocator,
                entryId,
                projection: full ? "full" : "compact",
                ...continuationInput,
              }),
            );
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
              unmet,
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
              mode,
              leftRunIds: comparison.left.runIds,
              rightRunIds: comparison.right.runIds,
              ...omitUndefined({
                leftExperimentIds: experiments(comparison.left),
                rightExperimentIds: experiments(comparison.right),
              }),
            }),
          );
          if (json) yield* writeJson(document);
          if (json && maxRegressions === undefined) return 0;
          if (document.issues.length > 0)
            return yield* usage(`Comparison incomplete: ${document.issues.map((issue) => issue.code).join(", ")}.`);
          const attempts = new Map<string, ReturnType<typeof projectAttempt>>();
          for (const member of [...document.comparison.left.members, ...document.comparison.right.members]) {
            if (attempts.has(member.locator)) continue;
            const attempt = yield* select("attempt.get", () =>
              selectInspectionOperation(opened, { kind: "attempt.get", locator: member.locator }),
            );
            const usageDocument = yield* select("attempt.usage", () =>
              selectInspectionOperation(opened, { kind: "attempt.usage", locator: member.locator }),
            );
            attempts.set(member.locator, yield* project("attempt.get", () => projectAttempt(attempt, usageDocument)));
          }
          if (!json) yield* writeText(renderComparison(document.comparison, attempts));
          const regressed = comparisonRegressions(document.comparison, attempts);
          if (comparisonGateExitCode(regressed, maxRegressions) === 1) {
            yield* write(
              "stderr",
              `Regression gate failed: ${regressed} regressed; maximum ${maxRegressions}.\n${comparisonEvidenceNote(document.comparison)}`,
            );
            return 1;
          }
          return 0;
        }
        if (decodedLocator === undefined && runIds.length === 0 && experimentIds.length === 0) {
          if (current) {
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
          const document = yield* select("overview.get", () =>
            selectInspectionOperation(opened, { kind: "overview.get", ...history }),
          );
          yield* writeText(
            renderOverview(yield* project("overview.get", () => projectOverview(document)), {
              all,
              source: { kind: "recorded" },
            }),
          );
          return 0;
        }
        if (runIds.length > 0) {
          const rendered: string[] = [];
          for (const runId of runIds) {
            const document = yield* select("run.get", () =>
              selectInspectionOperation(opened, {
                kind: "run.get",
                runId,
              }),
            );
            rendered.push(renderRun(yield* project("run.get", () => projectRun(document)), { compact }));
          }
          yield* writeText(rendered.join(""));
          return 0;
        }
        if (experimentIds.length > 0) {
          const rendered: string[] = [];
          for (const experimentId of experimentIds) {
            const document = yield* select("experiment.get", () =>
              selectInspectionOperation(opened, {
                kind: "experiment.get",
                ...history,
                experimentId,
                ...continuationInput,
              }),
            );
            rendered.push(renderExperiment(yield* project("experiment.get", () => projectExperiment(document))));
          }
          if (currentExperimentRead) {
            const document = yield* select("project.get", () =>
              selectInspectionOperation(opened, { kind: "project.get", experimentIds }),
            );
            rendered.push(renderCurrentExperimentNeedsRun(document.project));
          }
          yield* writeText(rendered.join(""));
          return 0;
        }
        const selectedLocator = decodedLocator!.locator;
        if (source) {
          const document = yield* select("attempt.sources", () =>
            selectInspectionOperation(opened, {
              kind: "attempt.sources",
              locator: selectedLocator,
            }),
          );
          yield* writeText(
            renderSources(yield* project("attempt.sources", () => projectSources(document, selectedLocator))),
          );
          return 0;
        }
        if (execution) {
          if (expand !== undefined) {
            const detail = yield* select("attempt.trace.detail", () =>
              selectTraceDetailByStableId(opened, selectedLocator, expand, byteOffset),
            );
            yield* writeText(
              renderTraceDetail(
                yield* project("attempt.trace.detail", () => projectTraceDetail(detail, selectedLocator)),
              ),
            );
            return 0;
          }
          const outline = yield* select("attempt.trace", () =>
            selectInspectionOperation(opened, {
              kind: "attempt.trace",
              locator: selectedLocator,
              ...(traceId === undefined ? {} : { traceId }),
              ...(fromEventId === undefined ? {} : { fromEventId }),
              ...(actorId === undefined ? {} : { actorId }),
              ...(eventType === undefined ? {} : { eventType }),
              ...(outcome === undefined ? {} : { outcome }),
              ...(continuation === undefined ? {} : { continuation }),
            }),
          );
          const trace = yield* project("attempt.trace", () => projectTrace(outline, selectedLocator));
          yield* writeText(
            renderTrace(trace, typeof parsed.values.record === "string" ? parsed.values.record : undefined),
          );
          return 0;
        }
        if (timing) {
          const document = yield* select("attempt.timing", () =>
            selectInspectionOperation(opened, {
              kind: "attempt.timing",
              locator: selectedLocator,
              ...(continuation === undefined ? {} : { continuation }),
            }),
          );
          yield* writeText(
            renderTiming(
              yield* project("attempt.timing", () => projectTiming(document, selectedLocator)),
              facts.stdout,
            ),
          );
          return 0;
        }
        if (showUsage) {
          const document = yield* select("attempt.usage", () =>
            selectInspectionOperation(opened, {
              kind: "attempt.usage",
              locator: selectedLocator,
              ...continuationInput,
            }),
          );
          yield* writeText(renderUsage(yield* project("attempt.usage", () => projectUsage(document, selectedLocator))));
          return 0;
        }
        if (diff) {
          const document = yield* select("attempt.diff", () =>
            selectInspectionOperation(opened, {
              kind: "attempt.diff",
              locator: selectedLocator,
              ...(changeId === undefined ? {} : { changeId }),
              ...(continuation === undefined ? {} : { continuation }),
            }),
          );
          yield* writeText(renderDiff(yield* project("attempt.diff", () => projectDiff(document, selectedLocator))));
          return 0;
        }
        const document = yield* select("attempt.get", () =>
          selectInspectionOperation(opened, {
            kind: "attempt.get",
            locator: selectedLocator,
          }),
        );
        const attemptUsage = yield* select("attempt.usage", () =>
          selectInspectionOperation(opened, { kind: "attempt.usage", locator: selectedLocator }),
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
            typeof parsed.values.record === "string" ? parsed.values.record : undefined,
          ),
        );
        return 0;
      }),
    );
  });
}

export function selectTraceDetailByStableId(
  source: InspectionFactSource,
  locator: string,
  stableId: string,
  offset?: number,
): InspectionSuccessDocumentFor<"attempt.trace.detail"> {
  const selector = inspectionTraceSelector(stableId, offset);
  const decoded = Schema.decodeUnknownResult(
    // Branded persisted identities are decoded at the operation boundary.
    inspectionProtocolRegistry["attempt.trace.detail"].request,
  )({
    kind: "attempt.trace.detail",
    locator,
    selector: selector.kind === "execution-evidence" ? { ...selector, limit: 256 * 1024 } : selector,
  });
  if (Result.isFailure(decoded))
    throw new InspectionOperationError({
      code: "inspection-request-invalid",
      operation: "attempt.trace.detail",
      reason: `Invalid execution ID ${JSON.stringify(stableId)}.`,
    });
  return selectInspectionOperation(source, decoded.success);
}

function identityArguments(value: string | boolean | string[] | undefined): readonly string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value : [];
}

function parseRunIds(
  value: string | boolean | string[] | undefined,
  flag = "run",
): readonly Schema.Schema.Type<typeof RunIdSchema>[] | string {
  const values = identityArguments(value);
  const output: Schema.Schema.Type<typeof RunIdSchema>[] = [];
  for (const candidate of values) {
    const decoded = Schema.decodeUnknownResult(RunIdSchema)(candidate);
    if (Result.isFailure(decoded)) return `Invalid --${flag} value ${JSON.stringify(candidate)}.`;
    if (!output.includes(decoded.success)) output.push(decoded.success);
  }
  return output.sort(compareIdentity);
}

function parseExperimentIds(
  value: string | boolean | string[] | undefined,
): readonly Schema.Schema.Type<typeof ExperimentIdSchema>[] | string {
  const values = identityArguments(value);
  const output: Schema.Schema.Type<typeof ExperimentIdSchema>[] = [];
  for (const candidate of values) {
    const decoded = Schema.decodeUnknownResult(ExperimentIdSchema)(candidate);
    if (Result.isFailure(decoded)) return `Invalid --experiment value ${JSON.stringify(candidate)}.`;
    if (!output.includes(decoded.success)) output.push(decoded.success);
  }
  return output.sort(compareIdentity);
}
function compareIdentity(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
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
      const leftSelection = parseComparisonSelection(left.positionals);
      const rightSelection = parseComparisonSelection(right.positionals);
      if (typeof leftSelection === "string") return yield* usage(leftSelection);
      if (typeof rightSelection === "string") return yield* usage(rightSelection);
      if (!left.positionals.length || !right.positionals.length) return yield* usage(COMPARE_HELP);
      const values = { ...left.values, ...right.values };
      const mode = values.mode ?? "paired";
      if (mode !== "paired" && mode !== "exact" && mode !== "side-by-side")
        return yield* usage("--mode must be paired, exact, or side-by-side.");
      const threshold = values["max-regressions"];
      const maxRegressions = threshold === undefined ? undefined : Number(threshold);
      if (
        threshold !== undefined &&
        (typeof threshold !== "string" || !/^[0-9]+$/.test(threshold) || !Number.isSafeInteger(maxRegressions))
      )
        return yield* usage("--max-regressions must be a non-negative safe integer.");
      if (mode === "side-by-side" && maxRegressions !== undefined)
        return yield* usage("--max-regressions requires paired or exact mode.");
      return yield* runShow(values.json === true ? ["--json"] : [], {
        left: leftSelection,
        right: rightSelection,
        mode,
        maxRegressions,
      });
    }),
});

export function comparisonGateExitCode(regressed: number, maximum: number | undefined): 0 | 1 {
  return maximum !== undefined && regressed > maximum ? 1 : 0;
}

export type ShowOperationsInput =
  | { readonly kind: "overview"; readonly current: boolean; readonly includeHistory?: boolean }
  | { readonly kind: "runs"; readonly runIds: readonly InspectionOperationFor<"run.get">["runId"][] }
  | {
      readonly kind: "experiments";
      readonly experimentIds: readonly InspectionOperationFor<"experiment.get">["experimentId"][];
      readonly includeHistory?: boolean;
      readonly continuation?: string | undefined;
    }
  | {
      readonly kind: "assertion-matrix";
      readonly experimentIds: readonly InspectionOperationFor<"experiment.get">["experimentId"][];
      readonly includeHistory?: boolean;
      readonly continuation?: string | undefined;
      readonly evalIdPrefix: string | undefined;
    }
  | {
      readonly kind: "attempt";
      readonly locator: string;
      readonly slice: "summary" | "source" | "timing" | "usage";
      readonly continuation?: string | undefined;
    }
  | {
      readonly kind: "attempt";
      readonly locator: string;
      readonly slice: "assertions";
      readonly entryId: string | undefined;
      readonly projection: "compact" | "full";
      readonly continuation?: string | undefined;
    }
  | {
      readonly kind: "attempt";
      readonly locator: string;
      readonly slice: "execution";
      readonly traceId?: string | undefined;
      readonly fromEventId?: string | undefined;
      readonly actorId: string | undefined;
      readonly eventType: string | undefined;
      readonly outcome: InspectionOperationFor<"attempt.trace">["outcome"];
      readonly continuation: string | undefined;
    }
  | {
      readonly kind: "attempt";
      readonly locator: string;
      readonly slice: "diff";
      readonly changeId: string | undefined;
      readonly continuation?: string | undefined;
    };

/** Fixed document order for the resource-oriented JSON Lines view. */
export function showOperations(input: ShowOperationsInput): readonly InspectionOperation[] {
  const history = "includeHistory" in input && input.includeHistory ? { includeHistory: true } : {};
  const continuation =
    "continuation" in input && input.continuation !== undefined ? { continuation: input.continuation } : {};
  if (input.kind === "runs") return input.runIds.map((runId) => ({ kind: "run.get", runId }));
  if (input.kind === "assertion-matrix")
    return [
      {
        kind: "experiments.assertions",
        ...history,
        experimentIds: [...new Set(input.experimentIds)].sort(),
        ...(input.evalIdPrefix === undefined ? {} : { evalIdPrefix: input.evalIdPrefix }),
        ...continuation,
      },
    ];
  if (input.kind === "experiments")
    return input.experimentIds.map((experimentId) => ({
      kind: "experiment.get",
      experimentId,
      ...history,
      ...continuation,
    }));
  if (input.kind === "overview") return [{ kind: input.current ? "project.get" : "overview.get", ...history }];
  const locator = input.locator;
  switch (input.slice) {
    case "assertions":
      return input.entryId === undefined
        ? [{ kind: "attempt.assertions", locator, projection: input.projection }]
        : [
            {
              kind: "attempt.assertion.detail",
              locator,
              entryId: Schema.decodeUnknownSync(AssertionEntryIdSchema)(input.entryId),
              projection: input.projection,
              ...continuation,
            },
          ];
    case "source":
      return [{ kind: "attempt.sources", locator }];
    case "execution":
      return [
        omitUndefined({
          kind: "attempt.trace" as const,
          locator,
          traceId: input.traceId,
          fromEventId: input.fromEventId,
          actorId: input.actorId,
          eventType: input.eventType,
          outcome: input.outcome,
          continuation: input.continuation,
        }),
      ];
    case "timing":
      return [
        {
          kind: "attempt.timing",
          locator,
          ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
        },
      ];
    case "usage":
      return [{ kind: "attempt.usage", locator, ...continuation }];
    case "diff":
      return [
        {
          kind: "attempt.diff",
          locator,
          ...(input.changeId === undefined ? {} : { changeId: input.changeId }),
          ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
        },
      ];
    default:
      return [
        { kind: "attempt.get", locator },
        { kind: "attempt.usage", locator },
      ];
  }
}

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
    return `Artifacts  ${artifacts.state}\n${artifacts.state !== "available" ? "" : artifacts.value.artifacts.map((artifact) => `${artifact.artifactId}  ${artifact.label}  ${artifact.mediaType}  ${artifact.byteLength} bytes`).join("\n")}\n`;
  }
  if (document.operation === "attempt.artifact") return renderArtifact(document.artifact);
  return "";
}
