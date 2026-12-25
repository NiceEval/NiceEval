import { archivedRunRecordAttachmentPersistence } from "./archived-run/persistence.ts";
import { identityManifestsRecordAttachmentPersistence } from "./identity-manifests/persistence.ts";
import { experimentPresentationRecordAttachmentPersistence } from "./experiment-presentation/persistence.ts";
import { evalPresentationRecordAttachmentPersistence } from "./eval-presentation/persistence.ts";
import { attemptNotesRecordAttachmentPersistence } from "./attempt-note/persistence.ts";
import { judgeUsageRecordAttachmentPersistence } from "./judge-usage/persistence.ts";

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
import { interactionLogRecordAttachmentPersistence } from "./interaction-log/persistence.ts";
import { sandboxCommandsRecordAttachmentPersistence } from "./sandbox-commands/persistence.ts";
import { sourcesRecordAttachmentPersistence } from "./sources/persistence.ts";
import { turnContextsRecordAttachmentPersistence } from "./turn-contexts/persistence.ts";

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
  interactionLogRecordAttachmentPersistence,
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
  archivedRunRecordAttachmentPersistence,
] as const);
