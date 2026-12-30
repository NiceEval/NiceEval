import { preflightFailedEvent, preflightText } from "./preflight.ts";
import { planLocatorAccept } from "../operations.ts";
import { rawExperimentHost as experimentHost } from "../runtime.ts";
import type { ExperimentHostRequirements } from "../requirements.ts";
import { Effect, Result } from "effect";

import {
  CliArguments,
  CliInterruption,
  CliInvocationFacts,
  CliOutput,
  type CliOptionDefinition,
  type CliParsedTokens,
} from "../../../cli/application.ts";
import type { CliFeatureError, CliCommandContribution } from "../../../cli/contribution.ts";
import { externalCliFailure } from "../../../cli/feature-failure.ts";
import type { ExternalCause } from "../../../shared/external-cause.ts";
import { ProjectConfiguration } from "../../../cli/project-configuration.ts";
import {
  createFeedbackCoordinator,
  createHumanRenderer,
  createInputGuard,
  createJsonRenderer,
  renderHumanCommandPlan,
  resolveOutputForm,
} from "../../../runner/feedback/index.ts";
import type { WarningEvent } from "../../../runner/feedback/json.ts";
import { renderSessionListText, renderSessionShowText } from "../../../runner/session.ts";
import { sessionListDocumentToJson, sessionShowDocumentToJson } from "./session-protocol.ts";
import type { CurrentReuseReadbackSnapshot } from "../../../runner/reuse-readback.ts";
import { formatIdentityExplanation } from "../../../runner/feedback/identity-explanation.ts";
import type {
  ExperimentHostDryComparison,
  ExperimentHostDryPlan,
  ExperimentHostDrySlot,
  ExperimentHostError,
  ExperimentHostJsonValue,
  ExperimentHostSelectionProblem,
} from "../types.ts";
import type { RegradeBlocked } from "../../../runner/regrade/position.ts";
import { evalHost } from "../../../eval/host/index.ts";
import { browsableExperimentPaths } from "../../../shared/aggregate.ts";
import {
  type ExperimentHostRenamePlan,
  type ExperimentHostRenameResult,
  type ExperimentHostSharedStateEvidence,
  type ExperimentHostAfterEvent,
  type ExperimentHostAfterResult,
} from "../index.ts";
import { ExperimentCliTerminal } from "./terminal.ts";
import { experimentDisplayLabel, experimentOutputFields } from "../../presentation.ts";
import { EXP_PLAN_FORMAT, EXP_PLAN_VERSION } from "./plan-protocol.ts";
import { type EXP_SUBCOMMANDS, rerunCommand } from "./rerun-command.ts";
export {
  decodeExpPlanDocument,
  ExpPlanDocumentSchema,
  ExpPlanWarningSchema,
  type ExpPlanDocument,
  type ExpPlanWarning,
} from "./plan-protocol.ts";

type ExperimentCliRequirements =
  | CliArguments
  | CliInterruption
  | CliInvocationFacts
  | CliOutput
  | ExperimentCliTerminal
  | ProjectConfiguration
  | ExperimentHostRequirements;
type ExperimentCliError = CliFeatureError<ExternalCause>;

const option = (type: "string" | "boolean", summary: string, multiple?: true) =>
  Object.freeze({
    type,
    multiple,
    help: Object.freeze({ summary, visibility: "public" as const }),
  });

const optionalTier = (summary: string, defaultValue: string, values: readonly string[], separated = false) =>
  Object.freeze({
    type: "boolean" as const,
    optionalValue: Object.freeze({
      default: defaultValue,
      ...(separated ? { separated: true as const } : {}),
      values: Object.freeze([...values]),
    }),
    help: Object.freeze({ summary, visibility: "public" as const }),
  });

const HELP_OPTION = Object.freeze({
  type: "boolean" as const,
  short: "h",
  help: Object.freeze({ summary: "Show command help.", visibility: "public" as const }),
});

export const EXP_NORMAL_CLI_OPTIONS = Object.freeze({
  experiment: option(
    "string",
    "Select an exact Experiment ID or a directory ending in /; repeat to select a set.",
    true,
  ),
  attempts: option("string", "Run each selected Eval this many times."),
  "max-concurrency": option("string", "Limit concurrent Attempt execution."),
  "max-build-concurrency": option("string", "Limit concurrent Sandbox build preparation."),
  "max-before-cache-concurrency": option("string", "Limit concurrent Sandbox before-cache preparation."),
  "sandbox-before-cache": option("string", "Use or bypass the Sandbox before cache."),
  // Let the root parser route retired options to this owner's migration error.
  "sandbox-setup-cache": Object.freeze({
    type: "string",
    help: Object.freeze({ summary: "Use --sandbox-before-cache.", visibility: "hidden" }),
  }),
  timeout: option("string", "Set the per-Attempt timeout in milliseconds."),
  budget: option("string", "Set the Invocation budget in USD."),
  tag: option("string", "Select only Evals with this tag."),
  junit: option("string", "Write a required JUnit report."),
  json: option("boolean", "Write the command's machine document or event stream."),
  dry: optionalTier("Preview without running: check, plan (default) or steps.", "plan", ["plan", "check", "steps"]),
  rerun: optionalTier("Require failed or all targets to run again.", "failed", ["failed", "all"], true),
  regrade: option("string", "Grade earlier results again: auto (default), only or all; only and all start no Agent."),
  "keep-sandbox": optionalTier("Keep failed or all finished Sandboxes.", "failed", ["failed", "all"]),
  "pause-on-failure": option("boolean", "Pause failed Attempts before cleanup for native debugging."),
  "no-pause": option("boolean", "Disable failure pauses configured by the project."),
  "early-exit": option("boolean", "Stop remaining attempts after a passing result."),
  "no-early-exit": option("boolean", "Force all configured attempts to run."),
  help: HELP_OPTION,
} satisfies Readonly<Record<string, CliOptionDefinition>>);

export const EXP_LIST_CLI_OPTIONS = Object.freeze({
  evals: option("boolean", "List Evals instead of Experiments."),
  tag: option("string", "Select only Evals with this tag."),
  json: option("boolean", "Write the catalog machine document."),
  help: HELP_OPTION,
} satisfies Readonly<Record<string, CliOptionDefinition>>);

export const EXP_STATUS_CLI_OPTIONS = Object.freeze({
  experiment: option("string", "List only Invocations of Experiments under this path prefix.", true),
  all: option("boolean", "Include completed Invocation status entries."),
  json: option("boolean", "Write the status machine document."),
  help: HELP_OPTION,
} satisfies Readonly<Record<string, CliOptionDefinition>>);

export const EXP_ACCEPT_CLI_OPTIONS = Object.freeze({
  run: option("string", "Accept every member of one exact source Run.", true),
  to: option("string", "Accept into a renamed target Experiment."),
  dry: option("boolean", "Preview acceptance without publishing a Run."),
  "confirm-source": option("string", "Confirm the exact source-only changes reviewed in --dry."),
  json: option("boolean", "Write the machine document of a whole-Run rename (--run with --to)."),
  help: HELP_OPTION,
} satisfies Readonly<Record<string, CliOptionDefinition>>);

export const EXP_RECOVER_CLI_OPTIONS = Object.freeze({
  // Declared only so the refusal can name it instead of calling it unknown.
  json: Object.freeze({
    type: "boolean",
    help: Object.freeze({ summary: "Not supported; recovery is human-only.", visibility: "hidden" }),
  }),
  "recover-shared-state": option("string", "Name a shared-state key for explicit recovery."),
  "owner-token": option("string", "Provide the exact shared-state owner token."),
  "confirm-owner-terminated": option("boolean", "Confirm the recorded owner has terminated."),
  "confirm-remote-quiesced": option("boolean", "Confirm remote shared state is quiesced."),
  help: HELP_OPTION,
} satisfies Readonly<Record<string, CliOptionDefinition>>);

/** `exp` is a command family; its composition schema is its own frozen union. */
const EXP_CLI_OPTIONS = Object.freeze({
  ...EXP_LIST_CLI_OPTIONS,
  ...EXP_STATUS_CLI_OPTIONS,
  ...EXP_ACCEPT_CLI_OPTIONS,
  ...EXP_RECOVER_CLI_OPTIONS,
  // Last, because its --dry also accepts a level.
  ...EXP_NORMAL_CLI_OPTIONS,
} satisfies Readonly<Record<string, CliOptionDefinition>>);

const EXP_HELP = `Run and maintain Experiments:
  niceeval exp [<experiment-prefix> [<eval-prefix>...]] [options]
  niceeval exp --experiment <id-or-dir/> [--experiment <id-or-dir/>...] [<eval-prefix>...] [options]
  niceeval exp ... --dry[=plan|check|steps]
  niceeval exp list [<experiment-prefix>] [--evals] [--tag <tag>] [--json]
  niceeval exp status [<invocation-id>] [--all] [--json]
  niceeval exp accept (@<locator>... | --run <run-id>) [--to <experiment-id>] [--dry]
  After a crash: niceeval exp recover --help

Run options:
  --experiment <id-or-dir/>      select an exact ID or physical directory prefix (repeatable)
  --attempts <n>                 run each selected Eval this many times
  --max-concurrency <n>          limit concurrent Attempt execution
  --max-build-concurrency <n>    limit concurrent Sandbox build preparation
  --max-before-cache-concurrency <n>
                                  limit concurrent Sandbox before-cache preparation
  --sandbox-before-cache <use|bypass>
                                  select the Sandbox before cache path
  --timeout <ms>                 set the per-Attempt timeout
  --budget <usd>                 set the Invocation budget
  --tag <tag>                    select only Evals with this tag
  --rerun[=failed|all]           require selected targets to run again
  --regrade <auto|only|all>      auto: grade earlier results again where possible, otherwise run (default)
                                  only: never start an Agent or Sandbox
                                  all: like only, and ask every Judge again
  --keep-sandbox[=failed|all]    retain selected finished Sandboxes
  --pause-on-failure            wait for Enter before cleaning up failed Attempts
  --no-pause                    disable configured failure pauses
  --early-exit / --no-early-exit
  --dry[=plan]                   show which results are reused and which Evals would run
  --dry=check                    check selection and Sandbox linking without reading results
  --dry=steps                    show every preparation step of one Experiment
  --json                         write machine output or the Invocation event stream
  --junit <path>                 write a required JUnit report

  -h, --help                     show this help

Use --experiment to select an Experiment named list, status, accept or recover.
`;

const LIST_HELP = `List what can run:
  niceeval exp list [<experiment-prefix>] [--evals] [--tag <tag>] [--json]

Options:
  --evals      list Evals; with an Experiment, only those it selects
  --tag <tag>  select only Evals with this tag
  --json       write the Experiment catalog machine document
  -h, --help   show this help
`;

const ACCEPT_HELP = `Accept exact historical results into a new Run:
  niceeval exp accept @<locator>... [--to <experiment-id>] [--dry]
  niceeval exp accept --run <run-id> [--dry]
  niceeval exp accept --run <run-id> --to <experiment-id> [--dry] [--json]

@<attempt> accepts the grading made during the execution; @<attempt>/<grading> accepts a later one.

Options:
  --run <run-id>        accept one exact source Run
  --to <experiment-id>  accept into a renamed Experiment; its behavior must be unchanged
  --dry                 preview acceptance without writing
  --confirm-source <digest>  confirm equivalent behavior after reviewing source changes
  --json                write the machine document; only for --run with --to
  -h, --help            show this help
`;

const STATUS_HELP = `Show what is running in this project:
  niceeval exp status [--experiment <prefix>] [--all] [--json]
  niceeval exp status <invocation-id> [--json]

With an Invocation ID, shows the phase, Sandbox name and latest action of every Attempt.

Options:
  --experiment <prefix>  list only Experiments under this path prefix
  --all                  include completed Invocations
  --json                 write the status machine document
  -h, --help             show this help
`;

const RECOVER_USAGE = `niceeval exp recover <experiment> [--recover-shared-state <key>
    --owner-token <token> --confirm-owner-terminated --confirm-remote-quiesced]`;

const RECOVER_HELP = `Run the after hook of an Experiment whose Run was killed:
  ${RECOVER_USAGE}

Options:
  --recover-shared-state <key>  inspect or recover this shared-state owner
  --owner-token <token>         provide the exact owner token shown by inspection
  --confirm-owner-terminated    confirm the recorded owner has terminated
  --confirm-remote-quiesced     confirm remote shared state is quiesced
  -h, --help                    show this help

To recover a Run left active, use niceeval run recover --orphaned.
`;

function failure(operation: string, cause: unknown, exitCode = 1, display?: string): ExperimentCliError {
  return externalCliFailure(cause, {
    feature: "experiments",
    operation,
    exitCode,
    display,
  });
}

function isWorkspaceAccessPreflightError(cause: unknown): boolean {
  const inspect = (value: unknown): boolean => {
    if (value === null || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    if (
      typeof record.code === "string" &&
      (record.code.startsWith("workspace-access.") || record.code === "sandbox.workspace-access-unsupported")
    ) {
      return true;
    }
    if (typeof record.providerCode === "string" && record.providerCode === "sandbox.workspace-access-unsupported") {
      return true;
    }
    if (Array.isArray(record.issues) && record.issues.some((item) => inspect(item))) {
      return true;
    }
    if (typeof record.message === "string") {
      if (
        record.message.includes("sandbox.workspace-access-unsupported") ||
        record.message.includes("workspace-access.unexpected-for-direct-agent") ||
        record.message.includes("workspace-access.declaration-missing") ||
        record.message.includes("workspace-access.selector-invalid")
      ) {
        return true;
      }
    }
    if (record.cause !== undefined && record.cause !== value) {
      return inspect(record.cause);
    }
    return false;
  };
  return inspect(cause);
}

function discoveryFailure(operation: string, cause: ExperimentHostError): ExperimentCliError {
  const exitCode = cause.code === "experiment-display-name-invalid" || isWorkspaceAccessPreflightError(cause) ? 2 : 1;
  return failure(operation, cause, exitCode);
}

function planFailure(operation: string, cause: ExperimentHostError) {
  const text = preflightText(cause);
  return text === undefined
    ? Effect.fail(discoveryFailure(operation, cause))
    : write("stderr", text).pipe(Effect.as(1));
}

function write(channel: "stdout" | "stderr", text: string): Effect.Effect<void, ExperimentCliError, CliOutput> {
  return Effect.flatMap(CliOutput, (output) =>
    channel === "stdout" ? output.writeStdout(text) : output.writeStderr(text),
  ).pipe(Effect.mapError((cause) => failure(`write ${channel}`, cause)));
}

function numberFlag(
  value: string | boolean | string[] | undefined,
  name: string,
  positive = false,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9]+(?:\.[0-9]+)?$/u.test(value)) throw new Error(`${name} requires a number.`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || (positive && (!Number.isInteger(parsed) || parsed === 0))) {
    throw new Error(
      positive ? `${name} requires a positive integer.` : `${name} requires a non-negative finite number.`,
    );
  }
  return parsed;
}

function enumFlag<const Value extends string>(
  value: string | boolean | string[] | undefined,
  name: string,
  values: readonly Value[],
): Value | undefined {
  if (value === undefined) return undefined;
  const matched = values.find((candidate) => candidate === value);
  if (matched === undefined) throw new Error(`${name} accepts ${values.join(" or ")}.`);
  return matched;
}

function jsonDocument(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function userDatabaseStartupError(error: ExperimentHostError, json: boolean) {
  const output = json
    ? write(
        "stdout",
        jsonDocument({
          event: "warning",
          level: "error",
          code: error.code,
          message: error.message,
        } satisfies WarningEvent),
      )
    : write("stderr", `error (${error.code}): ${error.message}\n`);
  return output.pipe(Effect.as(1));
}

function catalogText(catalog: {
  readonly experiments: readonly {
    readonly id: string;
    readonly displayName: string;
    readonly description: string | undefined;
    readonly adapter: string | null;
    readonly model: string | undefined;
    readonly attempts: number;
    readonly evalIds: readonly string[];
    readonly labels: Readonly<Record<string, string | number>>;
  }[];
}): string {
  return (
    catalog.experiments
      .map((experiment) =>
        [
          experiment.displayName,
          experiment.id,
          experiment.description ?? "—",
          experiment.adapter,
          experiment.model ?? "—",
          `attempts=${experiment.attempts}`,
          `evals=${experiment.evalIds.length}`,
          `labels: ${
            Object.entries(experiment.labels)
              .map(([key, value]) => `${key}=${value}`)
              .join(", ") || "none"
          }`,
        ].join("\t"),
      )
      .join("\n") + (catalog.experiments.length === 0 ? "" : "\n")
  );
}

function catalogJson(catalog: {
  readonly experiments: readonly {
    readonly id: string;
    readonly displayName: string;
    readonly description: string | undefined;
    readonly adapter: string | null;
    readonly model: string | undefined;
    readonly attempts: number;
    readonly evalIds: readonly string[];
    readonly labels: Readonly<Record<string, string | number>>;
  }[];
}): string {
  return jsonDocument({
    experiments: catalog.experiments.map((experiment) => ({
      experimentId: experiment.id,
      displayName: experiment.displayName,
      ...(experiment.description === undefined ? {} : { description: experiment.description }),
      adapter: experiment.adapter,
      ...(experiment.model === undefined ? {} : { model: experiment.model }),
      attempts: experiment.attempts,
      evalCount: experiment.evalIds.length,
      labels: experiment.labels,
      selectedEvalIds: experiment.evalIds,
    })),
  });
}

function checkText(result: { readonly status: string; readonly pairCount: number | undefined }): string {
  return result.status === "linked"
    ? `Sandbox layers linked: ${result.pairCount} pairs.\n`
    : `Experiment selection: ${result.status}.\n`;
}

function selectionProblemText(result: ExperimentHostSelectionProblem): string {
  if (result.status === "experiment-no-match") {
    return `No experiment matched: ${result.selector ?? "(all)"}. Available paths: ${[...(result.candidates ?? [])].sort().join(", ") || "(none)"}.
Run \`niceeval exp --experiment <path> --dry\` to preview a plan.
`;
  }
  if (result.status === "eval-no-match") {
    return `No eval matched prefix: ${result.selector ?? ""} in experiments selected by ${(result.experimentIds ?? []).join(", ") || "(all)"}.
Positional args after the first select eval id prefixes. To select separate experiments in one Invocation,
use: niceeval exp --experiment <first-id> --experiment <second-id>
`;
  }
  return `No evals selected: ${(result.experimentIds ?? []).join(", ") || "(all)"} matched 0 evals. Available eval prefixes: ${browsableExperimentPaths(result.candidates ?? result.experimentIds ?? []).join(", ") || "(none)"}.
Run \`niceeval exp ${(result.experimentIds ?? []).join(", ") || "(all)"} --dry\` to see what it covers, or drop the eval filter to run every eval selected by those experiments.
`;
}

function acceptText(
  results: readonly {
    readonly runId: string;
    readonly sourceLocator: string;
    readonly locator: string;
    readonly fingerprint: string;
  }[],
): string {
  const accepted = results
    .map(
      (result) =>
        `Accepted source Attempt ${result.sourceLocator} into new Run ${result.runId}. Result locator remains ${result.locator}. Current fingerprint: ${result.fingerprint}
`,
    )
    .join("");
  const commands = [...new Set(results.map((result) => result.runId))]
    .map((runId) => `show: niceeval show run:${runId}\n`)
    .join("");
  return `${accepted}${commands}`;
}

function identityExplanationLines(comparisons: readonly ExperimentHostDryComparison[]): string[] {
  const lines = ["mismatch", "match"].flatMap((result) =>
    comparisons.flatMap(function comparisonExplanation({ explanation, ...comparison }) {
      if (explanation === undefined || comparison.result !== result) return [];
      if (explanation.kind === "unexplained") return [explanation.diagnostic.summary];
      if (explanation.kind === "changed")
        return explanation.deltas.flatMap((delta) => formatIdentityExplanation({ kind: "changed", deltas: [delta] }));
      return formatIdentityExplanation(explanation);
    }),
  );
  // One file can belong to both identities.
  return [...new Set(lines)];
}

function sourceReviewText(digest: string): string {
  return `Review every source change. Only confirm if task, scoring and execution behavior are equivalent.\nRepeat the same selection without --dry and add --confirm-source ${digest}\n`;
}

function acceptMembersText(
  members: readonly {
    readonly locator: string;
    readonly evalId: string;
    readonly attempt: number;
    readonly comparisons: readonly ExperimentHostDryComparison[];
  }[],
): string {
  return (
    members
      .map((member) =>
        [
          `  ${member.evalId} #${String(member.attempt)} ${member.locator} ${member.comparisons.some((c) => c.explanation?.kind === "changed") ? "requires source review" : "eligible"}`,
          ...identityExplanationLines(member.comparisons).map((line) => `    ${line}`),
        ].join("\n"),
      )
      .join("\n") + "\n"
  );
}

function acceptRunPlanText(plan: {
  readonly sourceRunId: string;
  readonly members: Parameters<typeof acceptMembersText>[0];
  readonly sourceConfirmation: string | undefined;
}): string {
  if (plan.sourceConfirmation)
    return `Accept source Run ${plan.sourceRunId}\n${acceptMembersText(plan.members)}${sourceReviewText(plan.sourceConfirmation)}`;
  return `Accept source Run ${plan.sourceRunId}\n${acceptMembersText(plan.members)}${String(plan.members.length)} members eligible\nApply: niceeval exp accept --run ${plan.sourceRunId}\n`;
}

function acceptedRunText(
  sourceRunId: string,
  results: readonly {
    readonly runId: string;
    readonly sourceLocator: string;
    readonly locator: string;
    readonly fingerprint: string;
  }[],
): string {
  const targetRunId = results[0]?.runId ?? "unknown";
  return `Accepted source Run ${sourceRunId} into new Run ${targetRunId}. ${String(results.length)} reference members published.\n${acceptText(results)}`;
}

function sharedStateEvidenceText(evidence: ExperimentHostSharedStateEvidence): string {
  return `sharedState recovery target:
  key: ${evidence.key}
  experiment: ${evidence.experimentId}
  owner token: ${evidence.ownerToken}
  host: ${evidence.host}
  PID: ${evidence.pid}
  process identity: ${evidence.processIdentity}
  heartbeat: ${evidence.heartbeatAt}
`;
}

function teardownInspectionEvidence(
  inspection: ExperimentHostAfterResult,
): ExperimentHostSharedStateEvidence | undefined {
  return "evidence" in inspection ? inspection.evidence : undefined;
}

function teardownInspectionProblemText(inspection: ExperimentHostAfterResult): string | undefined {
  switch (inspection.status) {
    case "no-evidence":
      return `No recoverable sharedState ownership evidence exists for ${JSON.stringify(inspection.key)}.\n`;
    case "selection-not-unique":
      return "sharedState recovery requires an experiment selector that resolves to exactly one Experiment.\n";
    case "experiment-mismatch":
      return `sharedState key ${JSON.stringify(inspection.evidence.key)} belongs to experiment ${inspection.evidence.experimentId}, not ${inspection.selectedExperimentId}; refusing recovery.\n`;
    case "after-required":
      return `error: sharedState recovery requires the selected Experiment ${inspection.experimentId} to declare after as a function. The active generation was left unchanged.
`;
    case "recovery-confirmation-required":
      return `sharedState recovery requires \`--recover-shared-state <key> --owner-token <token> --confirm-owner-terminated --confirm-remote-quiesced\`.
`;
    default:
      return undefined;
  }
}

function teardownFailure(operation: string, cause: ExperimentHostError, recoveryKey?: string): ExperimentCliError {
  const code = cause.code;
  const message = cause.message;
  const display =
    code === "shared-state-recovery-registration-failed" && recoveryKey !== undefined
      ? `error: sharedState recovery for ${recoveryKey} could not clear the exact interrupted teardown registration: ${message}. The recovery generation remains closed.
`
      : code === "shared-state-recovery-already-released-registration-failed" && recoveryKey !== undefined
        ? `error: sharedState key ${recoveryKey} was already released, but NiceEval could not clear the exact stale teardown registration: ${message}. It did not rerun teardown.
`
        : code === "shared-state-recovery-completion-failed"
          ? `sharedState recovery could not release its exact owner token: ${message}\n`
          : recoveryKey === undefined
            ? undefined
            : `sharedState recovery refused: ${message}\n`;
  return failure(operation, cause, 1, display);
}

function dryRows(
  plan: Pick<ExperimentHostDryPlan, "slots" | "readbacks" | "lockedPairs" | "displayNames" | "workspaceAccess">,
) {
  type ProjectedSlot = {
    readonly runId: string;
    readonly slotId: string;
    readonly experimentId: string;
    readonly displayName: string;
    readonly evalId: string;
    readonly executionIdentityDigest: string;
    readonly evalGroupId: string | undefined;
    readonly evalGroupIndex: number | undefined;
    readonly attempt: number;
    readonly state: "reused" | "gap";
    readonly comparisons: readonly ExperimentHostDryComparison[];
    readonly action: ExperimentHostDrySlot["action"];
    readonly regradeBlocks: readonly RegradeBlocked[] | undefined;
    readonly reason: string | undefined;
    readonly scope: string | undefined;
    readonly issues: readonly ExperimentHostJsonValue[] | undefined;
  };
  const rows = new Map<
    string,
    {
      experimentId: string;
      displayName: string;
      evalId: string;
      workspaceAccess: import("../../../workspace-access/types.ts").WorkspaceAccessPlan | undefined;
      evalGroupId: string | undefined;
      evalGroupIndex: number | undefined;
      slots: ProjectedSlot[];
      readbacks: (CurrentReuseReadbackSnapshot & { readonly target: { readonly displayName: string } })[];
      locked: true | undefined;
    }
  >();
  for (const slot of plan.slots) {
    const { evalGroup, ...target } = slot.target;
    const evalGroupId = evalGroup?.id;
    const evalGroupIndex = evalGroup?.index;
    const key = JSON.stringify([target.experimentId, target.evalId]);
    const workspaceAccess = plan.workspaceAccess?.get(target.evalId);
    const row = rows.get(key) ?? {
      ...experimentOutputFields(target.experimentId, plan.displayNames),
      evalId: target.evalId,
      workspaceAccess,
      evalGroupId,
      evalGroupIndex,
      slots: [],
      readbacks: [],
      locked: undefined,
    };
    row.slots.push({
      ...target,
      displayName: row.displayName,
      evalGroupId,
      evalGroupIndex,
      state: slot.state === "reuse" ? "reused" : "gap",
      comparisons: slot.comparisons,
      action: slot.action,
      regradeBlocks: slot.state === "gap" && slot.regradeBlocks.length > 0 ? slot.regradeBlocks : undefined,
      reason: slot.state === "gap" ? slot.reason : undefined,
      scope: slot.state === "gap" ? slot.scope : undefined,
      issues: slot.state === "gap" && slot.reason === "dynamic-module-unresolved" ? slot.issues : undefined,
    });
    if (plan.lockedPairs.includes(key)) row.locked = true;
    rows.set(key, row);
  }
  for (const readback of plan.readbacks) {
    const key = JSON.stringify([readback.target.experimentId, readback.target.evalId]);
    const row = rows.get(key) ?? {
      ...experimentOutputFields(readback.target.experimentId, plan.displayNames),
      evalId: readback.target.evalId,
      workspaceAccess: plan.workspaceAccess?.get(readback.target.evalId),
      evalGroupId: undefined,
      evalGroupIndex: undefined,
      slots: [],
      readbacks: [],
      locked: undefined,
    };
    row.readbacks.push({
      ...readback,
      target: { ...readback.target, ...experimentOutputFields(readback.target.experimentId, plan.displayNames) },
    });
    if (plan.lockedPairs.includes(key)) row.locked = true;
    rows.set(key, row);
  }
  return [...rows.values()]
    .map((row) => ({
      ...row,
      slots: [...row.slots].sort((left, right) => left.attempt - right.attempt),
      readbacks: [...row.readbacks].sort((left, right) => left.target.attempt - right.target.attempt),
    }))
    .sort(
      (left, right) => left.experimentId.localeCompare(right.experimentId) || left.evalId.localeCompare(right.evalId),
    );
}

function dryText(
  plan: Parameters<typeof dryRows>[0] &
    Pick<
      ExperimentHostDryPlan,
      | "recoverablePairs"
      | "groups"
      | "beforeCache"
      | "regradePolicy"
      | "regradeJudgeCalls"
      | "judgeHeadersNotCompared"
      | "warnings"
    >,
  shape: {
    readonly totalAttempts: number;
    readonly evals: number;
    readonly configurations: number;
    readonly attempts: number;
  },
  pluginCount: number,
): string {
  const rows = dryRows(plan);
  const reused = plan.slots.filter((slot) => slot.state === "reuse").length;
  const lines = [
    `plan: ${shape.totalAttempts} attempts · ${shape.evals} evals × ${shape.configurations} experiments · attempts ${shape.attempts}`,
    ...(reused === 0 ? [] : [`using earlier results: ${reused}/${shape.totalAttempts}`]),
    ...regradeLines(plan),
    `plugins: ${pluginCount} lifecycle hooks`,
  ];
  if (plan.beforeCache !== undefined) {
    if (plan.beforeCache.nodes > 0) {
      const leafNote =
        plan.beforeCache.singlePairLeaves === 0 ? "" : ` (${plan.beforeCache.singlePairLeaves} single-pair leaves)`;
      lines.push(
        `before cache: ${plan.beforeCache.nodes} nodes · ${plan.beforeCache.publicationPoints} snapshots${leafNote}`,
      );
    }
    for (const warning of plan.beforeCache.warnings) {
      lines.push(`  warning (${warning.code}): ${warning.message}`);
    }
  }
  for (const warning of plan.warnings) {
    lines.push(`  warning (${warning.code}): ${warning.message}`);
  }
  for (const group of plan.groups) {
    for (const { lineage, origin } of group.state) {
      const start = origin.kind === "fresh" ? "no checkpoint" : `from ${origin.checkpoint.digest}`;
      lines.push(
        `State ${lineage.name} · ${experimentDisplayLabel(experimentOutputFields(group.experimentId, plan.displayNames))} / ${group.evalGroupId} cohort ${lineage.cohort} · ${start}`,
      );
    }
  }
  for (const row of rows) {
    const slots = row.slots;
    const reusedAttempts = slots.filter((slot) => slot.state === "reused").map((slot) => slot.attempt);
    const gaps = slots.filter((slot) => slot.state === "gap");
    const explanations = new Map(slots.map((slot) => [slot.attempt, identityExplanationLines(slot.comparisons)]));
    const reasons = new Map<string, number>();
    for (const slot of gaps) {
      const readback = row.readbacks.find((item) => item.target.attempt === slot.attempt);
      function previousVerdict() {
        if (readback?.state === "reused") return readback.verdict;
        if (readback?.verdict.state === "available") return readback.verdict.value;
        return undefined;
      }
      const why = dryReasonText(slot.reason, explanations.get(slot.attempt)?.[0], previousVerdict());
      const reason = slot.action.state === "regrade" ? regradeText(why, slot.action) : why;
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    const parts = [
      ...(row.locked ? ["running in another invocation"] : []),
      ...(plan.recoverablePairs.includes(JSON.stringify([row.experimentId, row.evalId]))
        ? ["previous run did not release this Eval; this run will take over"]
        : []),
      ...(reusedAttempts.length === 0 ? [] : [`using earlier results ×${reusedAttempts.length}`]),
      ...[...reasons].map(([reason, count]) => (count === 1 ? reason : `${reason} ×${count}`)),
    ];
    lines.push(`${experimentDisplayLabel(row)}  ${row.evalId}  ${parts.join(" · ") || "no attempts selected"}`);
    if (row.workspaceAccess !== undefined) {
      lines.push("EVIDENCE");
      lines.push(`  workspace access  ${row.workspaceAccess.collection} · agent workspace · post-run`);
    }
    const shownDetails = new Set<string>();
    for (const { action } of gaps) {
      if (action.state !== "execute" || action.regradeBlocked === undefined) continue;
      const { code, summary, source } = action.regradeBlocked;
      const place = source === undefined ? "" : ` at ${source.path}:${source.line}`;
      const detail = `cannot be graded again (${code}): ${summary}${place}`;
      if (!shownDetails.has(detail)) lines.push(`  ${detail}`);
      shownDetails.add(detail);
    }
    for (const slot of gaps) {
      if (
        slot.reason !== "identity-mismatch" &&
        slot.reason !== "grading-identity-mismatch" &&
        slot.reason !== "adoption-unproven"
      )
        continue;
      const details = explanations.get(slot.attempt)?.slice(1) ?? [];
      if (details.length > 0) {
        for (const detail of details) {
          if (shownDetails.has(detail)) continue;
          shownDetails.add(detail);
          lines.push(`  ${detail}`);
        }
      }
    }
    for (const readback of row.readbacks) {
      function readbackVerdict() {
        if (readback.state === "reused") return readback.verdict;
        if (readback.verdict.state === "available") return readback.verdict.value;
        return readback.verdict.state;
      }
      lines.push(`  earlier result ${readback.source.locator} · ${readbackVerdict()}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function regradeLines(
  plan: Pick<ExperimentHostDryPlan, "slots" | "regradePolicy" | "regradeJudgeCalls" | "judgeHeadersNotCompared">,
): readonly string[] {
  const { atMost, unbounded } = plan.regradeJudgeCalls;
  const count = (state: ExperimentHostDrySlot["action"]["state"]) =>
    plan.slots.filter(({ action }) => action.state === state).length;
  const regrades = count("regrade");
  const gaps = plan.regradePolicy === "auto" ? 0 : count("execute");
  return [
    ...(regrades === 0 ? [] : [`grading again: ${regrades}/${plan.slots.length} · ${judgeCallLimit(atMost)}`]),
    ...unbounded.map(
      ({ evalId, assertions }) =>
        `  no limit: ${evalId} · ${assertions.map(({ label, criterion, ordinal }) => label ?? `${criterion} (check ${ordinal + 1})`).join(", ")}`,
    ),
    ...(gaps === 0
      ? []
      : [`--regrade ${plan.regradePolicy}: ${gaps} attempts need an Agent and stay without a result`]),
    ...(plan.judgeHeadersNotCompared
      ? ["Judge header values are not compared; use --rerun if a changed header selects another model"]
      : []),
  ];
}

const judgeCallLimit = (atMost: number | null): string =>
  atMost === null ? "no limit on Judge calls" : `at most ${atMost} Judge ${atMost === 1 ? "call" : "calls"}`;

function regradeText(
  why: string,
  { method, judgeCalls, mayNeedRun }: Extract<ExperimentHostDrySlot["action"], { readonly state: "regrade" }>,
): string {
  const how = method === "replay" ? "replays test(t)" : "asks only the Judge";
  const calls = judgeCallLimit(judgeCalls.atMost);
  return `${why.replace("Needs rerun:", "Needs regrade:")} · ${how} · ${calls}${mayNeedRun ? " · may need a run" : ""}`;
}

function dryReasonText(reason: string | undefined, summary: string | undefined, verdict: string | undefined): string {
  switch (reason) {
    case "no-source-run":
    case "no-result":
      return "Not run yet";
    case "pending":
      return "Running";
    case "not-published":
      return "Run did not finish";
    case "identity-mismatch":
      return `Needs rerun: ${summary ?? "configuration changed"}`;
    case "grading-identity-mismatch":
      return `Needs rerun: ${summary ?? "grading changed"}`;
    case "regrade-requested":
      return "Needs rerun: --regrade all";
    case "verdict-ineligible":
      return `Needs rerun: last result ${verdict ?? "is not usable"}`;
    case "outcome-ineligible":
      return `Needs rerun: last attempt ${verdict ?? "did not complete successfully"}`;
    case "score-incomplete":
      return "Needs rerun: score incomplete";
    case "evidence-unavailable":
      return "Needs rerun: evidence missing";
    case "timeout-exceeded":
      return "Needs rerun: timed out";
    case "adoption-unproven":
      return "Needs review: earlier result not proven equivalent";
    case "stateful-input":
      return "Reruns every time: uses state";
    case "dynamic-module-unresolved":
      return "Cannot plan: an imported module could not be resolved";
    default:
      return "Needs rerun: earlier result is not usable";
  }
}

function dryJson(
  plan: Parameters<typeof dryRows>[0] &
    Pick<ExperimentHostDryPlan, "groups" | "beforeCache" | "regradeJudgeCalls" | "warnings">,
  shape: {
    readonly totalAttempts: number;
    readonly evals: number;
    readonly configurations: number;
    readonly attempts: number;
  },
  plugins: readonly unknown[],
): string {
  return jsonDocument({
    format: EXP_PLAN_FORMAT,
    schemaVersion: EXP_PLAN_VERSION,
    total: shape.totalAttempts,
    evals: shape.evals,
    configs: shape.configurations,
    attempts: shape.attempts,
    reused: plan.slots.filter((slot) => slot.state === "reuse").length,
    regradeJudgeCalls: plan.regradeJudgeCalls,
    matrix: dryRows(plan),
    groups: plan.groups.map((group) => ({
      ...group,
      ...experimentOutputFields(group.experimentId, plan.displayNames),
    })),
    plugins,
    ...(plan.beforeCache === undefined ? {} : { beforeCache: plan.beforeCache }),
    ...(plan.warnings.length === 0 ? {} : { warnings: plan.warnings }),
  });
}

function renameText(result: ExperimentHostRenamePlan | ExperimentHostRenameResult): string {
  const heading = `Source Run ${result.sourceRunId}\n${result.oldId ?? "Unknown source Experiment"} -> ${result.newId}\n`;
  if (result.status === "rejected") return `${heading}error: ${result.detail}\n`;
  if (result.status === "done")
    return `${heading}Accepted ${result.migrated.length} attempts into new Run ${result.runId}. Earlier Runs remain readable.${result.migrated[0] === undefined ? "" : `\n  source example: ${result.migrated[0].sourceLocator}`}\nNEXT\n  show: niceeval show run:${result.runId}\n  view: niceeval view run:${result.runId}\n`;
  if (result.blocked !== undefined) return `${heading}error: ${result.blocked.detail}\n`;
  return `${heading}${result.migrations.map((entry) => `  ${entry.evalId}  Attempt #${entry.attempt + 1}  ${entry.sourceLocator}`).join("\n")}\n${result.migrations.length} attempts can be used. Applying publishes a new Run; earlier Runs remain readable.\nNEXT\n  niceeval exp accept --run ${result.sourceRunId} --to ${result.newId}\n`;
}

function renameJson(result: ExperimentHostRenamePlan | ExperimentHostRenameResult): string {
  return jsonDocument({ ...result });
}

function parsed(argv: readonly string[], options: Readonly<Record<string, CliOptionDefinition>>) {
  return Effect.flatMap(CliArguments, (argumentsService) =>
    Effect.try({
      try: () => {
        for (const [oldName, newName] of [["--sandbox-setup-cache", "--sandbox-before-cache"]]) {
          if (argv.some((token) => token === oldName || token.startsWith(`${oldName}=`))) {
            throw new TypeError(`${oldName} is no longer supported. Use ${newName}.`);
          }
        }
        return argumentsService.parse(argv, options);
      },
      catch: (cause) => failure("parse command", cause),
    }),
  );
}

function invocationFacts() {
  return Effect.flatMap(CliInvocationFacts, ({ facts }) => facts).pipe(
    Effect.mapError((cause) => failure("read invocation facts", cause)),
  );
}

function factsAndConfig() {
  return Effect.gen(function* () {
    const invocation = yield* invocationFacts();
    const project = yield* ProjectConfiguration;
    const config = yield* project.load(invocation.cwd).pipe(Effect.mapError((cause) => failure("load config", cause)));
    return { invocation, config };
  });
}

function selection(positionals: readonly string[], experimentIds?: readonly string[]) {
  if (experimentIds !== undefined) {
    return {
      experimentIds: [...new Set(experimentIds)],
      evalSelectors: positionals.length === 0 ? undefined : positionals,
    };
  }
  const [experimentSelector, ...evalSelectors] = positionals;
  return {
    experimentSelector,
    evalSelectors: evalSelectors.length === 0 ? undefined : evalSelectors,
  };
}

function overrides(values: Record<string, string | boolean | string[] | undefined>) {
  const attempts = numberFlag(values.attempts, "--attempts", true);
  const timeoutMs = numberFlag(values.timeout, "--timeout");
  const budget = numberFlag(values.budget, "--budget");
  const maxConcurrency = numberFlag(values["max-concurrency"], "--max-concurrency", true);
  const maxBuildConcurrency = numberFlag(values["max-build-concurrency"], "--max-build-concurrency", true);
  const maxBeforeCacheConcurrency = numberFlag(
    values["max-before-cache-concurrency"],
    "--max-before-cache-concurrency",
    true,
  );
  const rerun = enumFlag(values.rerun, "--rerun", ["failed", "all"]);
  const regrade = enumFlag(values.regrade, "--regrade", ["auto", "only", "all"]);
  const keepSandbox = enumFlag(values["keep-sandbox"], "--keep-sandbox", ["failed", "all"]);
  const sandboxBeforeCache = enumFlag(values["sandbox-before-cache"], "--sandbox-before-cache", ["use", "bypass"]);
  return {
    attempts,
    timeoutMs,
    budget,
    maxConcurrency,
    maxBuildConcurrency,
    maxBeforeCacheConcurrency,
    rerun,
    regrade,
    keepSandbox,
    ...pauseOverride(),
    sandboxBeforeCache,
    ...earlyExitOverride(),
  };

  function pauseOverride() {
    if (values["no-pause"] === true) return { pauseOnFailure: false };
    if (values["pause-on-failure"] === true) return { pauseOnFailure: true };
    return {};
  }
  function earlyExitOverride() {
    if (values["no-early-exit"] === true) return { earlyExit: false };
    if (values["early-exit"] === true) return { earlyExit: true };
    return {};
  }
}

/** Parsed options of one `exp` subcommand and its positionals without the subcommand word. */
interface ExpInput {
  readonly values: Record<string, string | boolean | string[] | undefined>;
  readonly positionals: readonly string[];
}

const SUBCOMMANDS = {
  list: { options: EXP_LIST_CLI_OPTIONS, help: LIST_HELP, run: listExperiments },
  status: { options: EXP_STATUS_CLI_OPTIONS, help: STATUS_HELP, run: showStatus },
  accept: { options: EXP_ACCEPT_CLI_OPTIONS, help: ACCEPT_HELP, run: acceptResults },
  recover: { options: EXP_RECOVER_CLI_OPTIONS, help: RECOVER_HELP, run: recoverExperiment },
} as const satisfies Record<Exclude<(typeof EXP_SUBCOMMANDS)[number], "help">, unknown>;

const expCommand: CliCommandContribution<ExperimentCliRequirements, ExperimentCliError> = Object.freeze({
  name: "exp",
  summary: "run, preview, list, accept or recover Experiments, and show what is running",
  options: EXP_CLI_OPTIONS,
  run: (argv: readonly string[]) =>
    Effect.gen(function* () {
      // First parse only determines the family branch. The second, branch-owned
      // schema rejects irrelevant flags before facts, config, or .env are read.
      const preliminary = yield* parsed(argv, EXP_CLI_OPTIONS);
      const verb = subcommandWord(preliminary.tokens);
      if (verb === "help" && preliminary.positionals.length === 1)
        return yield* write("stdout", EXP_HELP).pipe(Effect.as(0));
      if (verb !== undefined && Object.hasOwn(SUBCOMMANDS, verb)) {
        const subcommand = SUBCOMMANDS[verb as keyof typeof SUBCOMMANDS];
        const { values, positionals } = yield* parsed(argv, subcommand.options);
        if (values.help === true) return yield* write("stdout", subcommand.help).pipe(Effect.as(0));
        return yield* subcommand.run({ values, positionals: positionals.slice(1) });
      }
      const input = yield* parsed(argv, EXP_NORMAL_CLI_OPTIONS);
      if (input.values.help === true) return yield* write("stdout", EXP_HELP).pipe(Effect.as(0));
      return yield* runExperiments(input);
    }),
});

/** After --experiment, a word selects Evals, so an Experiment may share a subcommand's name. */
function subcommandWord(tokens: CliParsedTokens["tokens"]): string | undefined {
  const first = tokens.find(
    (token) => token.kind === "positional" || (token.kind === "option" && token.name === "experiment"),
  );
  return first?.kind === "positional" ? first.value : undefined;
}

const DRY_LEVELS = {
  check: {
    options: ["dry", "experiment", "tag"],
    scope: "it only checks selection and Sandbox linking. Use --dry for the full plan",
  },
  steps: {
    options: ["dry", "experiment", "json"],
    scope: "it only shows the preparation steps of one Experiment",
  },
} as const;

function runExperiments(input: ExpInput) {
  return Effect.gen(function* () {
    const dry = enumFlag(input.values.dry, "--dry", ["plan", "check", "steps"]);
    if (dry === "check" || dry === "steps") {
      const level = DRY_LEVELS[dry];
      const unsupported = Object.keys(input.values).find(
        (name) => !(level.options as readonly string[]).includes(name),
      );
      if (unsupported !== undefined)
        return yield* write("stderr", `--dry=${dry} does not support --${unsupported}: ${level.scope}.\n`).pipe(
          Effect.as(1),
        );
      return yield* dry === "check" ? checkSelection(input) : showSteps(input);
    }
    const overridden = overrides(input.values);
    if ((overridden.regrade === "only" || overridden.regrade === "all") && overridden.rerun !== undefined) {
      yield* write(
        "stderr",
        `error: --regrade ${overridden.regrade} never starts an Agent, so it cannot be combined with --rerun.\n`,
      );
      return 2;
    }
    const { invocation, config } = yield* factsAndConfig();
    const planned = yield* Effect.result(
      experimentHost.invocation.plan({
        cwd: invocation.cwd,
        config,
        ...selection(input.positionals, exactExperiments(input)),
        ...(typeof input.values.tag === "string" ? { tag: input.values.tag } : {}),
        overrides: overridden,
        preview: dry !== undefined,
      }),
    );
    if (Result.isFailure(planned)) {
      if (planned.failure.code === "user-database-unsupported")
        return yield* userDatabaseStartupError(planned.failure, input.values.json === true);
      if (input.values.json === true) yield* write("stdout", jsonDocument(preflightFailedEvent(planned.failure)));
      return yield* planFailure("plan invocation", planned.failure);
    }
    const plan = planned.success;
    if (plan.status !== "ready") {
      if (input.values.json === true)
        yield* write("stdout", jsonDocument(preflightFailedEvent({ message: selectionProblemText(plan) })));
      yield* write("stderr", selectionProblemText(plan));
      return plan.status === "experiment-no-match" ? 2 : 1;
    }
    if (dry !== undefined) {
      if (plan.dry === undefined)
        return yield* Effect.fail(
          failure("preview invocation", new Error("Experiment Host did not return the requested dry plan.")),
        );
      yield* write(
        "stdout",
        input.values.json === true
          ? dryJson(plan.dry, plan.shape, plan.pluginAudit.occurrences)
          : dryText(plan.dry, plan.shape, plan.pluginAudit.occurrences.length),
      );
      return 0;
    }
    const interruption = yield* CliInterruption;
    if (!(yield* Effect.sync(interruption.enterGracefulDispatch))) return yield* Effect.interrupt;
    const terminal = yield* ExperimentCliTerminal;
    const profile = resolveOutputForm({
      json: input.values.json === true,
      isTTY: invocation.stderr.isTTY,
    });
    if (profile === "human" && plan.warnings.length > 0) {
      yield* write(
        "stderr",
        plan.warnings.map((warning) => `warning (${warning.code}): ${warning.message}\n`).join(""),
      );
    }
    const renderer =
      profile === "human"
        ? createHumanRenderer({
            io: terminal.feedback,
            command: [
              "niceeval",
              "exp",
              ...(Array.isArray(input.values.experiment)
                ? input.values.experiment.flatMap((id) => ["--experiment", id])
                : []),
              ...input.positionals,
            ]
              .join(" ")
              .trim(),
            rerunCommand: rerunCommand(input.values, input.positionals),
          })
        : createJsonRenderer({ io: terminal.feedback });
    const coordinator = createFeedbackCoordinator({
      profile,
      renderer,
      io: terminal.feedback,
      // Experiment Host installs one lossless multiplexing sink for feedback
      // and the project-local Session observer.
      activateSink: false,

      tickIntervalMs: undefined,
      onEvent: undefined,
    });
    const outcome = yield* Effect.result(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() =>
              createInputGuard({
                stdin: terminal.stdin,
                stderrIsTTY: terminal.feedback.stderr.isTTY,
                coordinator,
                onInterrupt: interruption.requestInterrupt,

                process: undefined,
              }),
            ),
            (guard) => Effect.sync(guard.stop),
          );
          return yield* experimentHost.invocation.run({
            plan: plan.plan,
            signal: interruption.invocationSignal,
            feedback: {
              coordinator,
              observeState:
                profile === "human"
                  ? undefined
                  : (event) => terminal.feedback.stdout.write(`${JSON.stringify(event)}\n`),
              onRegrade: (results) =>
                terminal.feedback.stderr.write(
                  `Grading ${results} earlier ${results === 1 ? "result" : "results"} again before any Agent starts.\n`,
                ),
            },
            ...(typeof input.values.junit === "string" ? { junitPath: input.values.junit } : {}),
          });
        }),
      ),
    );
    if (Result.isFailure(outcome)) {
      if (outcome.failure.code === "user-database-unsupported")
        return yield* userDatabaseStartupError(outcome.failure, input.values.json === true);
      if (outcome.failure.code === "runner-record-assertions-invalid") {
        yield* write("stderr", `error: ${outcome.failure.message}\n`);
        return 1;
      }
      return yield* Effect.fail(failure("run invocation", outcome.failure));
    }
    const result = outcome.success;
    if (result.feedback.kind === "not-requested") {
      return yield* Effect.fail(
        failure(
          "finish invocation feedback",
          new Error("Experiment Host returned without the requested presentation exit fold."),
        ),
      );
    }
    return result.feedback.exitCode;
  });
}

function exactExperiments(input: ExpInput): readonly string[] | undefined {
  return Array.isArray(input.values.experiment) ? input.values.experiment : undefined;
}

function checkSelection(input: ExpInput) {
  return Effect.gen(function* () {
    const { invocation, config } = yield* factsAndConfig();
    const checked = yield* experimentHost
      .check({
        cwd: invocation.cwd,
        config,
        ...selection(input.positionals, exactExperiments(input)),
        ...(typeof input.values.tag === "string" ? { tag: input.values.tag } : {}),
      })
      .pipe(Effect.result);
    if (Result.isFailure(checked)) return yield* planFailure("check", checked.failure);
    const result = checked.success;
    if (result.status !== "linked") {
      yield* write("stderr", selectionProblemText(result));
      return result.status === "experiment-no-match" ? 2 : 1;
    }
    yield* write("stdout", checkText(result));
    return 0;
  });
}

function showSteps(input: ExpInput) {
  return Effect.gen(function* () {
    const experiments = exactExperiments(input) ?? input.positionals.slice(0, 1);
    const evals = input.values.experiment === undefined ? input.positionals.slice(1) : input.positionals;
    const [experimentSelector] = experiments;
    const [evalSelector] = evals;
    if (experimentSelector === undefined || experiments.length > 1 || evals.length > 1) {
      return yield* write(
        "stderr",
        `error: --dry=steps expects one Experiment and an optional Eval
  fix: niceeval exp <experiment> [<eval>] --dry=steps
`,
      ).pipe(Effect.as(1));
    }
    const { invocation, config } = yield* factsAndConfig();
    const result = yield* experimentHost
      .debug({
        cwd: invocation.cwd,
        config,
        experimentSelector,
        evalSelector,
      })
      .pipe(Effect.mapError((cause) => failure("debug", cause)));
    switch (result.status) {
      case "experiment-no-match":
        yield* write(
          "stderr",
          `error: Experiment selector "${result.selector}" matched nothing
  exact candidates: ${result.candidates.join(", ") || "(none)"}
`,
        );
        return 1;
      case "experiment-ambiguous":
        yield* write(
          "stderr",
          `error: Experiment selector "${result.selector}" is ambiguous
  exact candidates: ${result.candidates.join(", ")}
`,
        );
        return 1;
      case "eval-no-match":
        yield* write(
          "stderr",
          `error: Eval selector "${result.selector}" matched nothing in Experiment "${result.experimentId}"
  exact candidates: ${result.candidates.join(", ") || "(none)"}
`,
        );
        return 1;
      case "eval-ambiguous":
        yield* write(
          "stderr",
          `error: Eval selector "${result.selector}" is ambiguous in Experiment "${result.experimentId}"
  exact candidates: ${result.candidates.join(", ")}
`,
        );
        return 1;
      case "planned":
        yield* write(
          "stdout",
          input.values.json === true
            ? jsonDocument({
                experimentId: result.experimentId,
                ...(result.evalId === undefined ? {} : { evalId: result.evalId }),
                evalIds: result.evalIds,
                beforeCachePlan: result.beforeCachePlan,
                commandPlan: result.commandPlan,
              })
            : `Sandbox preparation: ${result.beforeCachePlan.nodes.length} reusable steps · cache lookup: not checked\n${renderHumanCommandPlan(
                result.commandPlan,
                {
                  isTTY: invocation.stdout.isTTY,
                  noColor: invocation.noColor,
                  width: invocation.stdout.columns,
                },
              )}`,
        );
        return 0;
    }
  });
}

function evalListText(entries: readonly { readonly id: string; readonly description?: string | undefined }[]): string {
  const lines = entries.map(({ id, description }) => `  ${id}${description ? `  — ${description}` : ""}\n`);
  return `Discovered ${entries.length} evals:\n${lines.join("")}`;
}

function listExperiments({ values, positionals }: ExpInput) {
  return Effect.gen(function* () {
    const invocation = yield* invocationFacts();
    if (positionals.length > 1)
      return yield* write("stderr", "niceeval exp list accepts at most one experiment prefix.\n").pipe(Effect.as(1));
    if (values.evals === true && values.json === true)
      return yield* write("stderr", "niceeval exp list --evals does not support --json.\n").pipe(Effect.as(1));
    const project = yield* ProjectConfiguration;
    yield* project.load(invocation.cwd).pipe(Effect.mapError((cause) => failure("load config", cause)));
    const tag = typeof values.tag === "string" ? { tag: values.tag } : {};
    if (values.evals === true && positionals[0] === undefined) {
      // Also serves a project that has no Experiment yet.
      const evals = yield* evalHost
        .catalog({ cwd: invocation.cwd, ...tag })
        .pipe(Effect.mapError((cause) => failure("list Evals", cause.cause)));
      yield* write("stdout", evalListText(evals.entries));
      return 0;
    }
    const result = yield* experimentHost
      .catalog({
        cwd: invocation.cwd,
        ...selection(positionals),
        ...tag,
      })
      .pipe(Effect.mapError((cause) => discoveryFailure("list", cause)));
    if (result.experiments.length === 0 && positionals[0] !== undefined) {
      yield* write(
        "stderr",
        `No experiment matched: ${positionals[0]}. Available IDs: ${[...result.experimentIds].sort().join(", ") || "(none)"}.
Run \`niceeval exp --experiment <path> --dry\` to preview a plan.
`,
      );
      return 2;
    }
    if (values.evals === true) {
      const selected = new Set(result.experiments.flatMap((experiment) => experiment.evalIds));
      yield* write("stdout", evalListText(result.evals.filter(({ id }) => selected.has(id))));
      return 0;
    }
    yield* write("stdout", values.json === true ? catalogJson(result) : catalogText(result));
    return 0;
  });
}

function showStatus({ values, positionals }: ExpInput) {
  return Effect.gen(function* () {
    const [invocationSelector, ...extra] = positionals;
    const experiments = Array.isArray(values.experiment) ? values.experiment : [];
    if (
      extra.length > 0 ||
      experiments.length > 1 ||
      (invocationSelector !== undefined && (values.all === true || experiments.length > 0))
    ) {
      return yield* write(
        "stderr",
        "usage: niceeval exp status [--experiment <prefix>] [--all] | niceeval exp status <invocation-id>\n",
      ).pipe(Effect.as(1));
    }
    const invocation = yield* invocationFacts();
    if (invocationSelector !== undefined) {
      const result = yield* experimentHost.invocationStatus
        .show({ cwd: invocation.cwd, invocationSelector })
        .pipe(Effect.mapError((cause) => failure("show invocation status", cause)));
      yield* write(
        "stdout",
        values.json === true ? jsonDocument(sessionShowDocumentToJson(result)) : renderSessionShowText(result),
      );
      return 0;
    }
    const result = yield* experimentHost.invocationStatus
      .list({
        cwd: invocation.cwd,
        ...(values.all === true ? { all: true } : {}),
        experimentSelector: experiments[0],
      })
      .pipe(Effect.mapError((cause) => failure("list invocation status", cause)));
    yield* write(
      "stdout",
      values.json === true
        ? jsonDocument(sessionListDocumentToJson(result))
        : renderSessionListText(result, Date.now(), values.all === true),
    );
    return 0;
  });
}

function recoverExperiment({ values, positionals }: ExpInput) {
  return Effect.gen(function* () {
    if (values.json === true) {
      return yield* write(
        "stderr",
        "error: niceeval exp recover does not support --json. Retry without --json; recovery has a human-only interface.\n",
      ).pipe(Effect.as(1));
    }
    if (positionals.length !== 1) {
      return yield* write("stderr", `usage: ${RECOVER_USAGE}\n`).pipe(Effect.as(1));
    }
    const invocation = yield* invocationFacts();
    const project = yield* ProjectConfiguration;
    yield* project.load(invocation.cwd).pipe(Effect.mapError((cause) => failure("load config", cause)));
    const selector = positionals[0];
    const recoveryKey = typeof values["recover-shared-state"] === "string" ? values["recover-shared-state"] : undefined;
    const inspection = yield* experimentHost.after
      .inspect({
        cwd: invocation.cwd,
        currentHost: invocation.hostname,
        experimentSelector: selector,
        recoveryKey,
      })
      .pipe(Effect.mapError((cause) => failure("inspect teardown", cause)));
    if (
      inspection.status === "experiment-no-match" ||
      inspection.status === "eval-no-match" ||
      inspection.status === "empty-selection"
    ) {
      yield* write("stderr", selectionProblemText(inspection));
      return 1;
    }
    const evidence = teardownInspectionEvidence(inspection);
    if (evidence !== undefined) yield* write("stderr", sharedStateEvidenceText(evidence));
    if (
      inspection.status === "no-evidence" ||
      inspection.status === "selection-not-unique" ||
      inspection.status === "experiment-mismatch"
    ) {
      yield* write("stderr", teardownInspectionProblemText(inspection)!);
      return 1;
    }
    // Recovery evidence is deliberately available before confirmations.  This
    // preserves the after-kill operator flow while keeping the normal
    // teardown path free of Record migration and Invocation construction.
    if (
      recoveryKey !== undefined &&
      (typeof values["owner-token"] !== "string" ||
        values["confirm-owner-terminated"] !== true ||
        values["confirm-remote-quiesced"] !== true)
    ) {
      yield* write(
        "stderr",
        `sharedState recovery requires \`--recover-shared-state <key> --owner-token <token> --confirm-owner-terminated --confirm-remote-quiesced\`.
`,
      );
      return 1;
    }
    if (inspection.status === "after-required") {
      yield* write("stderr", teardownInspectionProblemText(inspection)!);
      return 1;
    }
    const interruption = yield* CliInterruption;
    const output = yield* CliOutput;
    const result = yield* experimentHost.after
      .run({
        cwd: invocation.cwd,
        currentHost: invocation.hostname,
        experimentSelector: selector,
        recoveryKey,
        ...(typeof values["owner-token"] === "string" ? { ownerToken: values["owner-token"] } : {}),
        ...(values["confirm-owner-terminated"] === true ? { confirmOwnerTerminated: true } : {}),
        ...(values["confirm-remote-quiesced"] === true ? { confirmRemoteQuiesced: true } : {}),
        signal: interruption.invocationSignal,
        observer: {
          observe(event: ExperimentHostAfterEvent) {
            if (event.type === "diagnostic") output.writeStderrSync(`${event.message}\n`);
          },
        },
      })
      .pipe(Effect.mapError((cause) => teardownFailure("run teardown", cause, recoveryKey)));
    if (result.status === "completed") {
      for (const experiment of result.experiments) {
        if (experiment.outcome === "succeeded") {
          yield* write(
            "stderr",
            `teardown done: ${experiment.experimentId}
`,
          );
        } else if (experiment.outcome === "failed") {
          yield* write(
            "stderr",
            `teardown failed: ${experiment.experimentId}: ${experiment.error ?? "unknown"}
`,
          );
        }
      }
    } else if (result.status === "recovered" || result.status === "already-released") {
      if (result.status === "recovered") {
        yield* write(
          "stderr",
          `teardown done: ${result.experimentId}
`,
        );
      }
      if (result.status === "already-released")
        yield* write(
          "stderr",
          `sharedState key ${result.key} was already released after its cleanup; its immutable recovery generation is already complete.
`,
        );
      yield* write(
        "stderr",
        `explicitly recovered sharedState key ${result.key} for experiment ${result.experimentId}.
`,
      );
    } else if (result.status === "recovery-teardown-failed") {
      yield* write(
        "stderr",
        `teardown failed: ${result.evidence.experimentId}: ${result.error}
`,
      );
    } else {
      const changedEvidence = teardownInspectionEvidence(result);
      if (changedEvidence !== undefined) yield* write("stderr", sharedStateEvidenceText(changedEvidence));
      const problem = teardownInspectionProblemText(result);
      if (problem !== undefined) yield* write("stderr", problem);
    }
    return result.status === "completed" || result.status === "recovered" || result.status === "already-released"
      ? 0
      : 1;
  });
}

function acceptFailure(cause: ExperimentHostError): ExperimentCliError {
  const details = identityExplanationLines(cause.comparisons ?? []).map((line) => `  ${line}`);
  return failure(
    "accept",
    cause,
    1,
    [`error: could not accept result: ${cause.code}: ${cause.message}`, ...details, ""].join("\n"),
  );
}

function acceptResults({ values, positionals }: ExpInput) {
  return Effect.gen(function* () {
    const confirmSource = typeof values["confirm-source"] === "string" ? values["confirm-source"] : undefined;
    if (confirmSource !== undefined && values.dry === true)
      return yield* write("stderr", "Use --confirm-source only when applying a reviewed preview.\n").pipe(Effect.as(1));
    const sourceRunIds = Array.isArray(values.run) ? values.run : [];
    const sourceRunId = sourceRunIds.length === 1 ? sourceRunIds[0] : undefined;
    const targetExperimentId =
      typeof values.to === "string" && values.to.trim().length > 0 ? values.to.trim() : undefined;
    if (values.to !== undefined && targetExperimentId === undefined)
      return yield* write("stderr", "niceeval exp accept --to requires a non-empty Experiment ID.\n").pipe(
        Effect.as(1),
      );
    if (sourceRunIds.length > 1 || sourceRunId === "")
      return yield* write("stderr", "niceeval exp accept --run requires one exact Run ID.\n").pipe(Effect.as(1));
    if (
      (sourceRunId === undefined && positionals.length === 0) ||
      (sourceRunId !== undefined && positionals.length > 0)
    ) {
      return yield* write(
        "stderr",
        "usage: niceeval exp accept @<locator>... [--to <experiment-id>] [--dry] | niceeval exp accept --run <run-id> [--to <experiment-id>] [--dry]\n",
      ).pipe(Effect.as(1));
    }
    const renamesRun = sourceRunId !== undefined && targetExperimentId !== undefined;
    if (values.json === true && !renamesRun)
      return yield* write("stderr", "niceeval exp accept supports --json only for --run with --to.\n").pipe(
        Effect.as(1),
      );
    if (confirmSource !== undefined && renamesRun)
      return yield* write(
        "stderr",
        "--confirm-source does not apply to --run with --to: a rename requires unchanged behavior.\n",
      ).pipe(Effect.as(1));
    const { invocation, config } = yield* factsAndConfig();
    if (renamesRun) {
      // A whole-Run rename proves more than locator acceptance and records its own reason, so it keeps its own operation.
      const renameInput = { cwd: invocation.cwd, sourceRunId, newId: targetExperimentId, config };
      const result =
        values.dry === true
          ? yield* experimentHost.rename
              .plan(renameInput)
              .pipe(Effect.mapError((cause) => failure("plan rename", cause)))
          : yield* experimentHost.rename.apply(renameInput).pipe(Effect.mapError((cause) => failure("rename", cause)));
      yield* write("stdout", values.json === true ? renameJson(result) : renameText(result));
      return result.status === "rejected" || (result.status === "plan" && result.blocked !== undefined) ? 1 : 0;
    }
    if (sourceRunId !== undefined) {
      if (values.dry === true) {
        const plan = yield* experimentHost.acceptRun
          .plan({ cwd: invocation.cwd, config, runId: sourceRunId })
          .pipe(Effect.mapError(acceptFailure));
        yield* write("stdout", acceptRunPlanText(plan));
        return 0;
      }
      const accepted = yield* experimentHost.acceptRun
        .apply({ cwd: invocation.cwd, config, runId: sourceRunId, confirmSource })
        .pipe(Effect.mapError(acceptFailure));
      yield* write("stdout", acceptedRunText(sourceRunId, accepted));
      return 0;
    }
    if (values.dry === true) {
      const { members, sourceConfirmation } = yield* planLocatorAccept({
        cwd: invocation.cwd,
        config,
        locators: positionals,
        ...(targetExperimentId !== undefined ? { targetExperimentId } : {}),
      }).pipe(Effect.mapError(acceptFailure));
      yield* write(
        "stdout",
        `Accept preview\n${acceptMembersText(members)}${sourceConfirmation ? sourceReviewText(sourceConfirmation) : ""}`,
      );
      return 0;
    }
    const result = yield* experimentHost
      .accept({
        confirmSource,
        cwd: invocation.cwd,
        config,
        locators: positionals,
        ...(targetExperimentId !== undefined ? { targetExperimentId } : {}),
      })
      .pipe(Effect.mapError(acceptFailure));
    yield* write("stdout", acceptText(result));
    return 0;
  });
}

/** The composition root receives frozen feature values; it never registers services. */
export const experimentCliContributions = Object.freeze([expCommand] as const);
