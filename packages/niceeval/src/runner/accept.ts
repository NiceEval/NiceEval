import { parseGradedLocator } from "../attempt-locator.ts";
import { createHash } from "node:crypto";
import { isSourceOnlyChange } from "./manifest.ts";
import type { ExecutionComparison } from "./reuse-plan.ts";
/**
 * Explicit acceptance is a Record v1 reference-only producer. It deliberately
 * has no dependency on the retired result graph: locator resolution, planning
 * and write-session publication all operate on one frozen Record v1 view.
 */
import { Effect } from "effect";

import type { SandboxPlanningServices } from "../sandbox/plan.ts";
import {
  type AdoptionProjectInput,
  type AdoptionProject,
  type CurrentAdoptionTarget,
  ExplicitAdoptionError,
  type ExplicitAdoptionOpenError,
  type ExplicitAdoptionReadError,
  type ExplicitAdoptionMember,
  type ExplicitAdoptionRunPlan,
  type ExplicitAdoptionRunReceipt,
  type ResolvedAdoptionAttempt,
  adoptionRecordRoot,
  adoptionStartedAt,
  buildExplicitAdoptionRunPlan,
  commitExplicitAdoptionRunPlans,
  createExplicitAdoptionInvocationId,
  loadAdoptionProject,
  prepareCurrentAdoptionTarget,
  prepareWholeRunAdoptionMembers,
  prepareExplicitAdoptionMember,
  resolveExplicitAttemptLocator,
  resolveExactAdoptionSourceRun,
  selectAdoptionTargetSlots,
  withAdoptionReader,
} from "./adoption.ts";
import type { Config, DiscoveredEval, DiscoveredExperiment } from "./types.ts";

export type AcceptFailureCode =
  | "malformed-locator"
  | "locator-not-found"
  | "accept-ineligible"
  | "duplicate-accept-member"
  | "planning-failed"
  | "batch-mismatch";

/** Compatibility adapter for the current CLI boundary only. */
export class AcceptError extends Error {
  readonly name = "AcceptError";

  readonly code: AcceptFailureCode;
  constructor(code: AcceptFailureCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface AcceptLocatorOptions {
  readonly cwd: string;
  readonly confirmSource?: string | undefined;
  readonly locator: string;
  readonly targetExperimentId?: string | undefined;
  readonly recordRoot?: string | undefined;
  readonly config?: Config | undefined;
  readonly evals?: readonly DiscoveredEval[] | undefined;
  readonly experiments?: readonly DiscoveredExperiment[] | undefined;
  readonly planningServices?: SandboxPlanningServices | undefined;
  readonly now?: (() => string | number) | undefined;
  /** Durable accepted-action context; never copied into the source Attempt. */
  readonly operatorReason?: string | undefined;
}

export interface AcceptLocatorsOptions extends Omit<AcceptLocatorOptions, "locator"> {
  readonly locators: readonly string[];
}

export interface AcceptRunOptions extends Omit<AcceptLocatorsOptions, "locators" | "targetExperimentId"> {
  readonly runId: string;
}

export interface AcceptedRunPreview {
  readonly sourceRunId: string;
  readonly members: readonly AcceptedAttemptPreview[];
}

export interface AcceptedAttempt {
  readonly invocationId: string;
  readonly runId: string;
  readonly slotId: string;
  /** A reference has the source Attempt's exact locator; it never mints one. */
  readonly locator: string;
  readonly sourceLocator: string;
  readonly fingerprint: string;
}

export interface AcceptedAttemptPreview {
  readonly comparisons: readonly ExecutionComparison[];
  readonly locator: string;
  readonly sourceLocator: string;
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
  readonly fingerprint: string;
}

export interface AcceptPreflight {
  readonly groups: readonly AcceptPreflightGroup[];
}

/** All native Record v1 failures before/while the formal publication runs. */
export type AcceptNativeError = ExplicitAdoptionOpenError;

interface AcceptPreflightGroup {
  readonly target: CurrentAdoptionTarget;
  readonly members: readonly ExplicitAdoptionMember[];
  readonly plan: ExplicitAdoptionRunPlan;
}

interface AcceptSourceGroup {
  readonly experimentId: string;
  readonly sources: readonly ResolvedAdoptionAttempt[];
}

function explicitError(code: ExplicitAdoptionError["code"], message: string): ExplicitAdoptionError {
  return new ExplicitAdoptionError(code, message);
}

function assertUniqueLocators(locators: readonly string[]): Effect.Effect<void, ExplicitAdoptionError> {
  return Effect.sync(() => {
    const seen = new Set<string>();
    for (const text of locators) {
      // One position cannot take two gradings of the same Attempt.
      const locator = parseGradedLocator(text)?.attempt ?? text;
      if (seen.has(locator)) {
        return false;
      }
      seen.add(locator);
    }
    return locators.length > 0;
  }).pipe(
    Effect.flatMap((valid) =>
      valid
        ? Effect.void
        : Effect.fail(
            explicitError(
              locators.length === 0 ? "adoption-target-invalid" : "adoption-batch-locator-duplicate",
              locators.length === 0
                ? "Explicit adoption requires at least one complete Attempt locator."
                : "One Attempt was supplied more than once.",
            ),
          ),
    ),
  );
}

function groupAcceptSources(sources: readonly ResolvedAdoptionAttempt[]): readonly AcceptSourceGroup[] {
  const grouped = new Map<string, ResolvedAdoptionAttempt[]>();
  for (const source of sources) {
    const group = grouped.get(source.originExperimentId);
    if (group === undefined) {
      grouped.set(source.originExperimentId, [source]);
    } else {
      group.push(source);
    }
  }
  return [...grouped.entries()].map(([experimentId, group]) => ({
    experimentId,
    sources: group,
  }));
}

/**
 * Shared frozen-reader preflight used by both dry and formal flows. The caller
 * supplies either a reader or the one write-session view; this keeps all
 * locators, source facts and target planning in one immutable Record view.
 */
function prepareAcceptPreflight(input: {
  readonly reader: Parameters<typeof resolveExplicitAttemptLocator>[0];
  readonly project: AdoptionProject;
  readonly locators: readonly string[];
  readonly targetExperimentId?: string | undefined;
  readonly startedAt: Parameters<typeof prepareCurrentAdoptionTarget>[0]["startedAt"];
  readonly operatorReason: string | undefined;
}): Effect.Effect<AcceptPreflight, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    yield* assertUniqueLocators(input.locators);
    const sources = yield* Effect.forEach(
      input.locators,
      (locator) => resolveExplicitAttemptLocator(input.reader, locator),
      { concurrency: 1 },
    );
    const sourceGroups: readonly AcceptSourceGroup[] =
      input.targetExperimentId !== undefined
        ? [{ experimentId: input.targetExperimentId, sources }]
        : groupAcceptSources(sources);
    const groups = yield* Effect.forEach(
      sourceGroups,
      (sourceGroup) =>
        Effect.gen(function* () {
          const target = yield* prepareCurrentAdoptionTarget({
            project: input.project,
            experimentId: sourceGroup.experimentId,
            startedAt: input.startedAt,
            hintRenamedTarget: input.targetExperimentId === undefined,
          });
          const members = yield* Effect.forEach(
            sourceGroup.sources,
            (source) =>
              prepareExplicitAdoptionMember({
                intent: "accept",
                reader: input.reader,
                target,
                source,
                evalId: source.originEvalId,
                attempt: source.originAttempt,
                operatorReason: input.operatorReason,
              }),
            { concurrency: 1 },
          );
          const selectedTarget = selectAdoptionTargetSlots(target, members);
          const plan = yield* buildExplicitAdoptionRunPlan({
            intent: "accept",
            target: selectedTarget,
            members,
          });
          return {
            target: selectedTarget,
            members,
            plan,
          };
        }),
      // Physical planning can be costly; retain one complete target at a time.
      { concurrency: 1 },
    );
    return { groups };
  });
}

// Bind the entire selection, including unchanged members, to the reviewed origin and target.
// The display uses shortened hashes. Authorization always uses the full execution and grading digests.
function sourceConfirmation(preflight: AcceptPreflight, runId?: string): string | undefined {
  const members = preflight.groups.flatMap((group) => group.members);
  if (!members.some((member) => member.comparisons.some((c) => isSourceOnlyChange(c.explanation)))) return undefined;
  const selected = members
    .map(({ source, target }) =>
      JSON.stringify([
        source.origin.runId,
        source.attempt.attemptId,
        source.executionIdentityDigest,
        source.grading.gradingId,
        source.grading.gradingIdentityDigest,
        target.experimentId,
        target.evalId,
        target.attempt,
        target.executionIdentityDigest,
        target.identity.grading,
      ]),
    )
    .sort();
  return createHash("sha256")
    .update(JSON.stringify(["source-review/v1", runId ?? null, selected]))
    .digest("hex");
}

function checkSourceConfirmation(preflight: AcceptPreflight, supplied: string | undefined, runId?: string) {
  if (sourceConfirmation(preflight, runId) === supplied) return Effect.void;
  return Effect.fail(
    explicitError(
      "accept-ineligible",
      "Source review is missing or stale. Preview this selection with --dry and verify equivalent behavior before confirming.",
    ),
  );
}

function projectAcceptPreview(preflight: AcceptPreflight): readonly AcceptedAttemptPreview[] {
  return preflight.groups.flatMap((group) =>
    group.members.map((member) => ({
      locator: member.locator,
      sourceLocator: member.locator,
      experimentId: group.target.experimentId,
      evalId: member.target.evalId,
      attempt: member.target.attempt,
      fingerprint: member.target.identity.execution,
      comparisons: member.comparisons,
    })),
  );
}

function receiptsForAccept(input: {
  readonly invocationId: string;
  readonly locators: readonly string[];
  readonly preflight: AcceptPreflight;
  readonly receipts: readonly ExplicitAdoptionRunReceipt[];
}): Effect.Effect<readonly AcceptedAttempt[], ExplicitAdoptionError> {
  return Effect.gen(function* () {
    if (input.receipts.length !== input.preflight.groups.length) {
      return yield* Effect.fail(
        explicitError(
          "adoption-provenance-invalid",
          "Explicit adoption publication returned a receipt for an unexpected target Run set.",
        ),
      );
    }
    const receiptsByExperiment = new Map<string, ExplicitAdoptionRunReceipt>();
    for (const receipt of input.receipts) {
      if (receiptsByExperiment.has(receipt.experimentId)) {
        return yield* Effect.fail(
          explicitError(
            "adoption-provenance-invalid",
            "Explicit adoption publication returned duplicate target-Experiment receipts.",
          ),
        );
      }
      receiptsByExperiment.set(receipt.experimentId, receipt);
    }
    const byLocator = new Map<string, AcceptedAttempt>();
    for (const group of input.preflight.groups) {
      const receipt = receiptsByExperiment.get(group.target.experimentId);
      if (receipt === undefined || receipt.members.length !== group.members.length) {
        return yield* Effect.fail(
          explicitError(
            "adoption-provenance-invalid",
            "Explicit adoption publication returned incomplete Member receipts.",
          ),
        );
      }
      const membersByLocator = new Map<string, ExplicitAdoptionRunReceipt["members"][number]>();
      for (const memberReceipt of receipt.members) {
        if (membersByLocator.has(memberReceipt.locator)) {
          return yield* Effect.fail(
            explicitError(
              "adoption-provenance-invalid",
              "Explicit adoption publication returned duplicate Member receipt locators.",
            ),
          );
        }
        membersByLocator.set(memberReceipt.locator, memberReceipt);
      }
      for (const member of group.members) {
        const memberReceipt = membersByLocator.get(member.locator);
        if (
          memberReceipt === undefined ||
          memberReceipt.locator !== member.locator ||
          memberReceipt.slotId !== member.target.slotId ||
          memberReceipt.sourceRunId !== member.source.origin.runId ||
          memberReceipt.attemptId !== member.source.attempt.attemptId
        ) {
          return yield* Effect.fail(
            explicitError(
              "adoption-provenance-invalid",
              "Explicit adoption publication returned a Member receipt with mismatched identity provenance.",
            ),
          );
        }
        if (byLocator.has(member.locator)) {
          return yield* Effect.fail(
            explicitError(
              "adoption-provenance-invalid",
              "Explicit adoption publication reused one locator across target Members.",
            ),
          );
        }
        byLocator.set(member.locator, {
          invocationId: input.invocationId,
          runId: receipt.runId,
          slotId: memberReceipt.slotId,
          locator: member.locator,
          sourceLocator: member.locator,
          fingerprint: member.target.identity.execution,
        });
      }
      if (membersByLocator.size !== group.members.length) {
        return yield* Effect.fail(
          explicitError(
            "adoption-provenance-invalid",
            "Explicit adoption publication returned an unexpected Member receipt.",
          ),
        );
      }
    }
    const ordered: AcceptedAttempt[] = [];
    for (const locator of input.locators) {
      const receipt = byLocator.get(locator);
      if (receipt === undefined) {
        return yield* Effect.fail(
          explicitError(
            "adoption-provenance-invalid",
            `Explicit adoption did not publish a receipt for locator "${locator}".`,
          ),
        );
      }
      ordered.push(receipt);
    }
    return ordered;
  });
}

function projectInput(input: AcceptLocatorsOptions): AdoptionProjectInput {
  return {
    cwd: input.cwd,
    config: input.config,
    evals: input.evals,
    experiments: input.experiments,
    planningServices: input.planningServices,
  };
}

function prepareAcceptRunPreflight(input: {
  readonly reader: Parameters<typeof resolveExplicitAttemptLocator>[0];
  readonly project: AdoptionProject;
  readonly runId: string;
  readonly startedAt: Parameters<typeof prepareCurrentAdoptionTarget>[0]["startedAt"];
  readonly operatorReason: string | undefined;
}): Effect.Effect<AcceptPreflight, ExplicitAdoptionReadError> {
  return Effect.gen(function* () {
    const sourceRun = yield* resolveExactAdoptionSourceRun({
      reader: input.reader,
      sourceRunId: input.runId,
    }).pipe(
      Effect.mapError((cause) =>
        cause.code === "adoption-source-run-not-found" ? explicitError("run-not-found", cause.message) : cause,
      ),
    );
    const target = yield* prepareCurrentAdoptionTarget({
      project: input.project,
      experimentId: sourceRun.experimentId,
      startedAt: input.startedAt,
    });
    const prepared = yield* prepareWholeRunAdoptionMembers({
      reader: input.reader,
      intent: "accept",
      sourceRun,
      target,
      operatorReason: input.operatorReason ?? `Accepted source Run ${input.runId}`,
    });
    const members = prepared.members.map((entry) => entry.member);
    const selectedTarget = selectAdoptionTargetSlots(target, members);
    const plan = yield* buildExplicitAdoptionRunPlan({ intent: "accept", target: selectedTarget, members });
    return { groups: [{ target: selectedTarget, members, plan }] };
  });
}

function acceptRunProjectInput(input: AcceptRunOptions): AdoptionProjectInput {
  return projectInput({ ...input, locators: [] });
}

export function planAcceptRun(input: AcceptRunOptions) {
  return Effect.gen(function* () {
    const root = yield* adoptionRecordRoot(input);
    const startedAt = yield* adoptionStartedAt(input.now);
    const project = yield* loadAdoptionProject(acceptRunProjectInput(input));
    const preflight = yield* withAdoptionReader({
      root,
      use: (reader) =>
        prepareAcceptRunPreflight({
          reader,
          project,
          runId: input.runId,
          startedAt,
          operatorReason: input.operatorReason,
        }),
    });
    return {
      sourceRunId: input.runId,
      members: projectAcceptPreview(preflight),
      sourceConfirmation: sourceConfirmation(preflight, input.runId),
    };
  });
}

export function acceptRun(input: AcceptRunOptions) {
  return Effect.gen(function* () {
    const root = yield* adoptionRecordRoot(input);
    const startedAt = yield* adoptionStartedAt(input.now);
    const resolvedProjectInput = acceptRunProjectInput(input);
    const project = yield* loadAdoptionProject(resolvedProjectInput);
    const preflight = yield* withAdoptionReader({
      root,
      use: (reader) =>
        prepareAcceptRunPreflight({
          reader,
          project,
          runId: input.runId,
          startedAt,
          operatorReason: input.operatorReason,
        }),
    });
    yield* checkSourceConfirmation(preflight, input.confirmSource, input.runId);
    const invocationId = yield* createExplicitAdoptionInvocationId();
    const receipts = yield* commitExplicitAdoptionRunPlans(
      root,
      invocationId,
      preflight.groups.map((group) => group.plan),
    );
    const locators = projectAcceptPreview(preflight).map((member) => member.locator);
    return yield* receiptsForAccept({ invocationId, locators, preflight, receipts });
  });
}

/**
 * Effect-native, reader-only acceptance planning. It opens only the shared
 * reader lease and creates neither a writer lock nor a Run.
 */
export function planAcceptLocators(input: AcceptLocatorsOptions) {
  return Effect.gen(function* () {
    const root = yield* adoptionRecordRoot(input);
    const startedAt = yield* adoptionStartedAt(input.now);
    const project = yield* loadAdoptionProject(projectInput(input));
    const preflight = yield* withAdoptionReader({
      root,
      use: (reader) =>
        prepareAcceptPreflight({
          reader,
          project,
          locators: input.locators,
          targetExperimentId: input.targetExperimentId,
          startedAt,
          operatorReason: input.operatorReason,
        }),
    });
    return { members: projectAcceptPreview(preflight), sourceConfirmation: sourceConfirmation(preflight) };
  });
}

/**
 * Freeze the complete preflight in one read transaction, then publish detached
 * references after the reader closes.
 */
export function acceptLocators(input: AcceptLocatorsOptions) {
  return Effect.gen(function* () {
    const root = yield* adoptionRecordRoot(input);
    const startedAt = yield* adoptionStartedAt(input.now);
    const resolvedProjectInput = projectInput(input);
    const project = yield* loadAdoptionProject(resolvedProjectInput);
    const preflight = yield* withAdoptionReader({
      root,
      use: (reader) =>
        prepareAcceptPreflight({
          reader,
          project,
          locators: input.locators,
          targetExperimentId: input.targetExperimentId,
          startedAt,
          operatorReason: input.operatorReason,
        }),
    });

    yield* checkSourceConfirmation(preflight, input.confirmSource);
    const invocationId = yield* createExplicitAdoptionInvocationId();
    const receipts = yield* commitExplicitAdoptionRunPlans(
      root,
      invocationId,
      preflight.groups.map((group) => group.plan),
    );
    return yield* receiptsForAccept({ invocationId, locators: input.locators, preflight, receipts });
  });
}

/** One-item native convenience without reconstructing a legacy result object. */
export function acceptLocator(input: AcceptLocatorOptions) {
  return acceptLocators({ ...input, locators: [input.locator] }).pipe(
    Effect.flatMap((receipts) => {
      const [receipt] = receipts;
      return receipt === undefined
        ? Effect.fail(
            explicitError(
              "adoption-provenance-invalid",
              "Explicit adoption published no receipt for its requested locator.",
            ),
          )
        : Effect.succeed(receipt);
    }),
  );
}
