// The one comparison between a recorded Attempt and a current position. Planning, explicit adoption,
// `show` and `view` all decide with it. Contract: docs/feature/experiments/architecture/cache.md, "复用资格".
import { Effect } from "effect";

import type { IdentityManifestEntry } from "../record/family/identity-manifests/schema.ts";
import type { GradingDocument } from "../record/model/core.ts";
import type { RunId } from "../record/model/identifiers.ts";
import type { RunContext } from "../record/model/run-context.ts";
import type { AttemptIdentity } from "./identity-ownership.ts";
import {
  explainIdentityMismatch,
  isSourceOnlyChange,
  type IdentityExplanation,
  type RecordedIdentityInputs,
} from "./manifest.ts";
import {
  executionDigestForExperiment,
  hasProvenNoExperimentHooks,
  type RenameIdentityTarget,
} from "./rename-identity.ts";

export interface CurrentIdentity extends RenameIdentityTarget {
  /** Position, execution identity and timeout together. */
  readonly executionIdentityDigest: string;
  readonly identity: AttemptIdentity;
  readonly identityManifest: IdentityManifestEntry | undefined;
}

/** Where the Attempt ran, and which of its gradings is used. */
export interface RecordedIdentity {
  readonly runId: RunId;
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
  readonly context: RunContext | undefined;
  readonly executionIdentityDigest: string;
  readonly grading: Pick<GradingDocument, "runId" | "gradingIdentityDigest">;
}

/**
 * `renamed` is proven by reconstructing the recorded digest. `source-only` still needs an operator's review.
 * Anything else that differs cannot be used.
 */
export type IdentityRelation =
  | { readonly kind: "same" }
  | { readonly kind: "renamed" | "source-only" | "different"; readonly explanation: IdentityExplanation };

export interface IdentityComparison {
  readonly execution: IdentityRelation;
  readonly grading: IdentityRelation;
}

const SAME = { kind: "same" } as const;

export const compareRecordedIdentity = Effect.fn("compareRecordedIdentity")(function* <Error>(input: {
  readonly current: CurrentIdentity;
  /** The Run that would use the Attempt under its new name. */
  readonly currentContext: RunContext | undefined;
  readonly recorded: RecordedIdentity;
  readonly readInputs: (runId: RunId) => Effect.Effect<RecordedIdentityInputs, Error>;
}): Effect.fn.Return<IdentityComparison, Error> {
  const { current, recorded } = input;
  const samePosition = recorded.evalId === current.evalId && recorded.attempt === current.attempt;
  const sameExperiment = recorded.experimentId === current.experimentId;
  const differs = (explanation: IdentityExplanation): IdentityRelation => ({
    kind: samePosition && sameExperiment && isSourceOnlyChange(explanation) ? "source-only" : "different",
    explanation,
  });

  let execution: IdentityRelation = SAME;
  if (recorded.executionIdentityDigest !== current.executionIdentityDigest) {
    const inputs = yield* input.readInputs(recorded.runId);
    const explanation = explainIdentityMismatch("execution", inputs, current.identityManifest);
    const renamed =
      samePosition &&
      !sameExperiment &&
      input.currentContext !== undefined &&
      recorded.context !== undefined &&
      hasProvenNoExperimentHooks(input.currentContext) &&
      hasProvenNoExperimentHooks(recorded.context) &&
      executionDigestForExperiment(current, recorded.experimentId) === recorded.executionIdentityDigest;
    execution = renamed ? { kind: "renamed", explanation } : differs(explanation);
  }
  let grading: IdentityRelation = SAME;
  if (recorded.grading.gradingIdentityDigest !== current.identity.grading) {
    const inputs = yield* input.readInputs(recorded.grading.runId);
    grading = differs(explainIdentityMismatch("grading", inputs, current.identityManifest));
  }
  return { execution, grading };
});
