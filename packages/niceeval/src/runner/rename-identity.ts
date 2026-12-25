import { slotExecutionIdentityDigestHex } from "./execution-identity.ts";
import type { RunContext } from "../record/model/run-context.ts";

/** Absence must be captured by the producer, never inferred from missing activities. */
export function hasProvenNoExperimentHooks(context: RunContext): boolean {
  const hooks = context.execution.experimentHooks;
  return hooks?.setup === "absent" && hooks.teardown === "absent";
}

/** Frozen current inputs; reconstruction never consults historical configuration. */
export interface RenameIdentityTarget {
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
  readonly timeout: { readonly domain: string; readonly milliseconds: number } | undefined;
  /** The execution identity this target would have under another Experiment ID; undefined when that is unprovable. */
  readonly renamedExecution: (experimentId: string) => string | undefined;
}

/** First-party experiment-rename/v1 proof, shared by explicit adoption and later reuse. */
export function executionDigestForExperiment(target: RenameIdentityTarget, experimentId: string): string | undefined {
  const execution = target.renamedExecution(experimentId);
  if (execution === undefined) return undefined;
  return slotExecutionIdentityDigestHex({
    experimentId,
    evalId: target.evalId,
    attempt: target.attempt,
    execution,
    timeout: target.timeout,
  });
}
