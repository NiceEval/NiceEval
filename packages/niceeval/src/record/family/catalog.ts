import { identityManifestsRecordAttachmentPersistence } from "./identity-manifests/persistence.ts";
import { experimentPresentationRecordAttachmentPersistence } from "./experiment-presentation/persistence.ts";
import { evalPresentationRecordAttachmentPersistence } from "./eval-presentation/persistence.ts";
import { attemptNotesRecordAttachmentPersistence } from "./attempt-note/persistence.ts";
import { judgeUsageRecordAttachmentPersistence } from "./judge-usage/persistence.ts";
import { Result, Schema } from "effect";

import { makeRecordAttachmentCatalog, type RecordAttachmentCatalog } from "../attachment/index.ts";
import { agentInstallRecordAttachmentPersistence } from "./agent-install/persistence.ts";
import { agentTurnsRecordAttachmentPersistence } from "./agent-turns/persistence.ts";
import { adapterUsageRecordAttachmentPersistence } from "./adapter-usage/persistence.ts";
import { attemptCostRecordAttachmentPersistence } from "./attempt-cost/persistence.ts";
import {
  attemptArtifactsRecordAttachmentPersistence,
  runArtifactsRecordAttachmentPersistence,
} from "./artifacts/persistence.ts";
import { assertionsRecordAttachmentPersistence } from "./assertions/persistence.ts";
import { fileChangesRecordAttachmentPersistence } from "./file-changes/persistence.ts";
import {
  executionTraceIndexRecordAttachmentPersistence,
  executionTracesRecordAttachmentPersistence,
} from "./execution-traces/persistence.ts";
import {
  attemptRunnerActivitiesRecordAttachmentPersistence,
  runRunnerActivitiesRecordAttachmentPersistence,
} from "./runner-activities/persistence.ts";
import {
  attemptRunnerDiagnosticsRecordAttachmentPersistence,
  runRunnerDiagnosticsRecordAttachmentPersistence,
} from "./runner-diagnostics/persistence.ts";
import { sandboxCommandsRecordAttachmentPersistence } from "./sandbox-commands/persistence.ts";
import { sourcesRecordAttachmentPersistence } from "./sources/persistence.ts";
import { turnContextsRecordAttachmentPersistence } from "./turn-contexts/persistence.ts";
import { NiceEvalRecordAttachments } from "./current.ts";

export { NiceEvalCurrentRecordAttachments, NiceEvalRecordAttachments } from "./current.ts";

/** Explicit durable Host composition; importing a family never registers it. */
export const NiceEvalRecordAttachmentPersistences = Object.freeze([
  attemptNotesRecordAttachmentPersistence,
  adapterUsageRecordAttachmentPersistence,
  judgeUsageRecordAttachmentPersistence,
  assertionsRecordAttachmentPersistence,
  attemptCostRecordAttachmentPersistence,
  agentInstallRecordAttachmentPersistence,
  agentTurnsRecordAttachmentPersistence,
  turnContextsRecordAttachmentPersistence,
  sandboxCommandsRecordAttachmentPersistence,
  attemptRunnerActivitiesRecordAttachmentPersistence,
  runRunnerActivitiesRecordAttachmentPersistence,
  attemptRunnerDiagnosticsRecordAttachmentPersistence,
  runRunnerDiagnosticsRecordAttachmentPersistence,
  fileChangesRecordAttachmentPersistence,
  executionTracesRecordAttachmentPersistence,
  executionTraceIndexRecordAttachmentPersistence,
  identityManifestsRecordAttachmentPersistence,
  experimentPresentationRecordAttachmentPersistence,
  evalPresentationRecordAttachmentPersistence,
  sourcesRecordAttachmentPersistence,
  attemptArtifactsRecordAttachmentPersistence,
  runArtifactsRecordAttachmentPersistence,
] as const);

function requireCatalog(result: Result.Result<RecordAttachmentCatalog, unknown>): RecordAttachmentCatalog {
  if (Result.isFailure(result)) {
    throw new Error("NiceEval official Record Attachment catalog is invalid");
  }
  return result.success;
}

export const NiceEvalRecordAttachmentCatalog = requireCatalog(
  makeRecordAttachmentCatalog(NiceEvalRecordAttachmentPersistences),
);

/** Family identities and source subsets derive from the logical definitions. */
export const NICE_EVAL_FAMILIES = Object.freeze([
  NiceEvalRecordAttachments.attemptNotes.family,
  NiceEvalRecordAttachments.adapterUsage.family,
  NiceEvalRecordAttachments.judgeUsage.family,
  NiceEvalRecordAttachments.assertions.family,
  NiceEvalRecordAttachments.attemptCost.family,
  NiceEvalRecordAttachments.agentInstall.family,
  NiceEvalRecordAttachments.agentTurns.family,
  NiceEvalRecordAttachments.turnContexts.family,
  NiceEvalRecordAttachments.sandboxCommands.family,
  NiceEvalRecordAttachments.runnerActivities.attempt.family,
  NiceEvalRecordAttachments.runnerDiagnostics.attempt.family,
  NiceEvalRecordAttachments.fileChanges.family,
  NiceEvalRecordAttachments.executionTraces.family,
  NiceEvalRecordAttachments.executionTraceIndex.family,
  NiceEvalRecordAttachments.identityManifests.family,
  NiceEvalRecordAttachments.experimentPresentation.family,
  NiceEvalRecordAttachments.evalPresentation.family,
  NiceEvalRecordAttachments.sources.family,
  NiceEvalRecordAttachments.artifacts.attempt.family,
] as const);

export const NICE_EVAL_OBSERVABILITY_SOURCE_FAMILIES = Object.freeze([
  NiceEvalRecordAttachments.adapterUsage.family,
  NiceEvalRecordAttachments.judgeUsage.family,
  NiceEvalRecordAttachments.agentTurns.family,
  NiceEvalRecordAttachments.executionTraces.family,
  NiceEvalRecordAttachments.turnContexts.family,
  NiceEvalRecordAttachments.sandboxCommands.family,
  NiceEvalRecordAttachments.runnerActivities.attempt.family,
  NiceEvalRecordAttachments.runnerDiagnostics.attempt.family,
] as const);

export type NiceEvalFamily = (typeof NICE_EVAL_FAMILIES)[number];

export const NiceEvalFamilySchema: Schema.Codec<NiceEvalFamily> = Schema.Literals([...NICE_EVAL_FAMILIES]);
