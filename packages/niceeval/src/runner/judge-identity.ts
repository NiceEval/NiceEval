import { scoreSchema, classifySchema, extractSchema, batchSchema } from "../assertions/score-match-schemas.ts";
import * as Schema from "effect/Schema";
import { AGENT_JUDGE_ALGORITHM_REVISION } from "../assertions/agent-judge-revisions.ts";
import { AGENT_JUDGE_SYSTEM_PREFIX, AGENT_JUDGE_TOOL_DESCRIPTION } from "../assertions/agent-judge.prompt.ts";
import { AgentJudgeBinarySubmissionSchema, AgentJudgeGradeSubmissionSchema } from "../assertions/agent-judge-audit.ts";
import { JUDGE_EVIDENCE_RUBRIC } from "../assertions/judge-evidence.prompt.ts";
import * as prompts from "../assertions/judge-presets.prompt.ts";
import * as scorePrompts from "../assertions/score-match.prompt.ts";
import { InspectionSha256 } from "../inspection/bytes.ts";
import { canonicalScoreMatchAuditJson } from "../assertions/score-match-audit.ts";
const hashIdentityPayload = (value: unknown) =>
  new InspectionSha256().update(new TextEncoder().encode(canonicalScoreMatchAuditJson(value))).digestHex();

/** Source closure selection includes aliases and wrappers conservatively. */
export function selectsOrdinaryJudge(source: readonly (readonly [string, string])[]): boolean {
  return source.some(([, content]) =>
    /\b(?:defineJudge|defineGrade|factuality|faithfulness|instructionFollowing|pairwisePreference|defineScoreMatch)\b|\.\s*(?:judge|grade)\s*\(/u.test(
      content,
    ),
  );
}

/** Parts of the Judge API whose meaning changed while the author's source can stay the same. */
export function judgeApiIdentity(source: readonly (readonly [string, string])[]) {
  const uses = (pattern: RegExp) => source.some(([, content]) => pattern.test(content));
  const callsJudge = uses(/\.\s*(?:judge|grade)\b|\{[^{}]*\b(?:judge|grade)\b[^{}]*\}\s*=/u);
  return {
    // Behavior 1: defineJudge() answers 0 or 1; it used to return a continuous score.
    ...(uses(/\bdefineJudge\b/u) ? { judgeDefinition: { behavior: 1 } } : {}),
    // Behavior 1: t.judge() and t.grade() read every Session; they used to read the main one.
    ...(callsJudge && uses(/\bnewSession\b/u) ? { attemptJudge: { behavior: 1 } } : {}),
    ...(uses(/\.\s*judge\s*\([^;]*\{[^{}]*\bevidence\b/u)
      ? { judgeEvidence: { content: hashIdentityPayload(JUDGE_EVIDENCE_RUBRIC) } }
      : {}),
  };
}

/** The continuation and batch algorithm applies only to Eval source that selects Faithfulness. */
export function selectsFaithfulness(source: readonly (readonly [string, string])[]): boolean {
  return source.some(([, content]) => /\bfaithfulness\b/u.test(content));
}

export const FAITHFULNESS_ALGORITHM_REVISION = 1;

/** Text and submission schemas are the same values consumed by the gateway. */
export function agentJudgeIdentity() {
  return {
    behavior: AGENT_JUDGE_ALGORITHM_REVISION,
    content: hashIdentityPayload({
      system: AGENT_JUDGE_SYSTEM_PREFIX,
      tool: AGENT_JUDGE_TOOL_DESCRIPTION,
      binary: Schema.toJsonSchemaDocument(AgentJudgeBinarySubmissionSchema).schema,
      grade: Schema.toJsonSchemaDocument(AgentJudgeGradeSubmissionSchema).schema,
    }),
  };
}

/** Code behavior not represented by prompts or response schemas. */
export function ordinaryJudgeIdentity() {
  return {
    behavior: 3,
    content: hashIdentityPayload({
      ...Object.fromEntries(Object.entries(prompts).filter(([, value]) => typeof value === "string")),
      binary: prompts.binaryJudgeRubric("{rubric}"),
      schemas: [scoreSchema, classifySchema, extractSchema, batchSchema].map(
        (schema) => Schema.toJsonSchemaDocument(schema).schema,
      ),
      instruction: scorePrompts.SCORE_MATCH_INSTRUCTION,
      output: scorePrompts.SCORE_MATCH_OUTPUT_INSTRUCTION,
      tool: scorePrompts.SCORE_MATCH_TOOL_DESCRIPTION,
      typesafeItem: scorePrompts.typesafeItemInstructions("{rubric}", 0),
      typesafeMaterial: scorePrompts.typesafeMaterialInstructions("{rubric}"),
    }),
  };
}
