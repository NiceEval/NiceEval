import { Schema } from "effect";
import { builtinScoreMatchVersion } from "../../assertions/builtin-score-match.ts";
import { defineGrade, defineJudge, type GradeChecklist } from "../../assertions/judge.ts";
import { factuality, faithfulness, instructionFollowing, pairwisePreference } from "../../assertions/judge-presets.ts";
import { defineEvidenceJudge } from "../../assertions/material.ts";
import type { ScoreMatch } from "../../assertions/match.ts";
import type { ScoreMatchAuditAny } from "../../assertions/score-match-audit.ts";

const text = Schema.String;
const Rubric = Schema.Struct({
  rubric: text,
  anchors: Schema.Array(Schema.Struct({ measurement: Schema.Finite, description: text })),
});
const Checklist = Schema.Struct({ criteria: Schema.Array(Schema.Struct({ point: text, weight: Schema.Finite })) });
const Binary = Schema.Struct({ rubric: text });
const Evidence = Schema.Struct({ source: text, predicate: text, question: text });
const Instructions = Schema.Struct({ instructions: Schema.Array(text) });
const Sealed = Schema.Struct({ definition: Schema.Unknown, ordinaryJudge: Schema.Unknown });

/** The largest group of items one classification call takes. */
const batchSize = 32;

export interface RestoredJudge {
  readonly match: ScoreMatch<unknown>;
  /** Null when nothing bounds the number of calls. */
  readonly atMostCalls: number | null;
  readonly detail: { readonly question: string } | undefined;
}

/**
 * Builds the Judge of a sealed audit again from the author's own words, with the prompts of this NiceEval version.
 * Returns undefined for a scoring callback written by the author, whose code the audit does not hold.
 */
export function restoreBuiltinJudge(name: string, audit: ScoreMatchAuditAny): RestoredJudge | undefined {
  const { definition, ordinaryJudge } = Schema.decodeUnknownSync(Sealed)(JSON.parse(audit.definition.config));
  if (builtinScoreMatchVersion(name, definition, ordinaryJudge) !== audit.definition.version) return undefined;
  const { maxCalls, maxMaterialBytes } = audit.definition.limits;
  const limits = {
    ...(maxCalls === undefined ? {} : { maxCalls }),
    ...(maxMaterialBytes === undefined ? {} : { maxMaterialBytes }),
  };
  const restored = (match: ScoreMatch<never>, calls: number | null, detail?: { question: string }) => ({
    match: match as ScoreMatch<unknown>,
    atMostCalls: calls === null ? (maxCalls ?? null) : Math.min(calls, maxCalls ?? calls),
    detail,
  });
  switch (name) {
    case "rubric-judge": {
      const { rubric, anchors } = Schema.decodeUnknownSync(Rubric)(definition);
      return restored(defineGrade({ rubric, anchors, ...limits }), 1);
    }
    case "checklist-judge": {
      const { criteria } = Schema.decodeUnknownSync(Checklist)(definition);
      return restored(defineGrade(criteria as GradeChecklist, limits), Math.ceil(criteria.length / batchSize));
    }
    case "binary-judge":
      return restored(defineJudge(Schema.decodeUnknownSync(Binary)(definition).rubric, limits), 1);
    case "judge-evidence": {
      const { source, predicate, question } = Schema.decodeUnknownSync(Evidence)(definition);
      return restored(defineEvidenceJudge({ source, predicate, question }, limits), 1, { question });
    }
    case "factuality":
      return restored(factuality(limits), 1);
    case "pairwise-preference":
      return restored(pairwisePreference(limits), 1);
    case "faithfulness":
      return restored(faithfulness(limits), null);
    case "instruction-following": {
      const material = Schema.decodeUnknownOption(Instructions)(JSON.parse(audit.input));
      const count = material._tag === "None" ? 0 : material.value.instructions.length;
      return restored(instructionFollowing(limits), Math.ceil(count / batchSize));
    }
    default:
      return undefined;
  }
}
