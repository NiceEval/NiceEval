import type { AgentJudgeReviewStart } from "../../assertions/agent-judge-gateway.ts";
import type { ResolvedJudgeConfig } from "../../assertions/types.ts";
import { builtinContextWindow } from "../../o11y/builtin-models.ts";
import type { InteractionLogAttachment } from "../../record/family/interaction-log/definition.ts";
import type { RecordAttachmentSessionBuilder } from "../../record/writer/current-attachment.ts";
import type { WorkspaceAccessCollectorSeal } from "../../workspace-access/types.ts";
import { judgeConfigIdentity, replyModelIdentity } from "../config-identity.ts";
import { stableIdentityJson } from "../execution-identity.ts";
import type { EvalResult } from "../types.ts";
import type { InteractionRecorder, SealedInteractionLog } from "./recorder.ts";
import { interactionDigest } from "./sandbox.ts";

/**
 * The parts of the Judge model configuration that shape a simulated user's replies, as the execution identity counts
 * them. The context window is the one in effect, because it decides when the conversation is compacted.
 */
export const simulatedUserModelDigest = (judge: ResolvedJudgeConfig): string =>
  interactionDigest(
    stableIdentityJson({
      ...replyModelIdentity(judgeConfigIdentity(judge)),
      contextWindow: judge.contextWindow ?? builtinContextWindow(judge.model) ?? null,
    }),
  );

/** One interaction per review conversation, from its first model call until its tools are released. */
export const recordAgentJudge =
  (recorder: InteractionRecorder) =>
  (review: AgentJudgeReviewStart): (() => void) => {
    const interaction = recorder.begin(
      "agentJudge",
      () => ({
        definitionDigest: `sha256:${review.definitionDigest}`,
        model: review.model ?? null,
        materialDigest: interactionDigest(review.material),
        steps: review.steps,
      }),
      undefined,
      () => [review.material],
    );
    return () => interaction.complete(() => ({}));
  };

/**
 * An access outside the workspace, or missing required access evidence, makes an execution `errored`.
 * `t.skip()` hides both, so a later grading without the skip must not start from this execution.
 */
export function blockIncompleteWorkspaceAccess(
  recorder: InteractionRecorder,
  collection: "required" | "best-effort",
  seal: Pick<WorkspaceAccessCollectorSeal, "collection" | "pathEscape">,
): void {
  if (seal.pathEscape !== undefined || (collection === "required" && seal.collection.state !== "complete"))
    recorder.block({ code: "recording-incomplete", detail: "workspace-access" });
}

export const interactionLogAttachment =
  (log: SealedInteractionLog) =>
  (build: RecordAttachmentSessionBuilder): InteractionLogAttachment => ({
    captureBehavior: log.captureBehavior,
    sourceCheck: log.sourceCheck,
    replay: log.replay,
    interactions: log.interactions.map((entry) => ({
      ...entry,
      body: entry.body === null ? null : build.content.bytes(entry.body),
    })),
  });

const logsByResult = new WeakMap<EvalResult, SealedInteractionLog>();
export function retainInteractionLog(result: EvalResult, log: SealedInteractionLog): void {
  logsByResult.set(result, log);
}
export function interactionLogForResult(result: EvalResult): SealedInteractionLog | undefined {
  return logsByResult.get(result);
}
/** Results live until the Invocation ends, and one log can hold as much as the output of its commands. */
export function releaseInteractionLog(result: EvalResult): void {
  logsByResult.delete(result);
}
