import { scoreSchema, classifySchema, extractSchema, batchSchema } from "../assertions/score-match-schemas.ts";
import * as Schema from "effect/Schema";
import { AGENT_JUDGE_ALGORITHM_REVISION } from "../assertions/agent-judge-revisions.ts";
import { AGENT_JUDGE_SYSTEM_PREFIX, AGENT_JUDGE_TOOL_DESCRIPTION } from "../assertions/agent-judge.prompt.ts";
import { AgentJudgeBinarySubmissionSchema, AgentJudgeGradeSubmissionSchema } from "../assertions/agent-judge-audit.ts";
import { JUDGE_EVIDENCE_RUBRIC } from "../assertions/judge-evidence.prompt.ts";
import * as prompts from "../assertions/judge-presets.prompt.ts";
import * as scorePrompts from "../assertions/score-match.prompt.ts";
import type { ModuleFact } from "./module-graph.ts";
import { syntaxNode, walkSyntax, type SyntaxNode } from "./source-normalization.ts";
import { EVALUATION_ALGORITHM } from "./types.ts";
import { InspectionSha256 } from "../inspection/bytes.ts";
import { canonicalScoreMatchAuditJson } from "../assertions/score-match-audit.ts";
const hashIdentityPayload = (value: unknown) =>
  new InspectionSha256().update(new TextEncoder().encode(canonicalScoreMatchAuditJson(value))).digestHex();

export interface PiRuntimeIdentity {
  readonly piCodingAgent: string;
  readonly piAi: string;
}

const selects = (source: readonly (readonly [string, string])[], pattern: RegExp): boolean =>
  source.some(([, content]) => pattern.test(content));

export const selectsAgentJudge = (source: readonly (readonly [string, string])[]): boolean =>
  selects(source, /\bdefineJudgeAgent\s*\(/u);

const keyName = (key: unknown, computed: unknown): string | undefined => {
  if (!syntaxNode(key)) return undefined;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return key.type === "Identifier" && computed !== true && typeof key.name === "string" ? key.name : undefined;
};

// Here `user` names an operating-system account.
const SANDBOX_COMMAND = /^(?:shell|command|(?:run|start)(?:Command|Shell)(?:OrThrow)?)$/u;

function namesSimulatedUser(program: SyntaxNode): boolean {
  const commandOptions = new Set<unknown>();
  let found = false;
  walkSyntax(program, (node) => {
    if (node.type === "CallExpression" && syntaxNode(node.callee)) {
      const { callee } = node;
      const name =
        callee.type === "MemberExpression" ? keyName(callee.property, callee.computed) : keyName(callee, false);
      if (name !== undefined && SANDBOX_COMMAND.test(name) && Array.isArray(node.arguments))
        for (const argument of node.arguments) commandOptions.add(argument);
    }
    if (node.type === "Identifier") found ||= node.name === "defineUser";
    if (node.type === "MemberExpression") found ||= keyName(node.property, node.computed) === "user";
    if (
      (node.type === "ObjectExpression" || node.type === "ObjectPattern") &&
      !commandOptions.has(node) &&
      Array.isArray(node.properties)
    )
      found ||= node.properties.some(
        (property) => syntaxNode(property) && keyName(property.key, property.computed) === "user",
      );
  });
  return found;
}

/**
 * True when the source may use a simulated user, however `user` is reached: `t.user`, a destructured
 * `user`, or an options object built apart from `send`. An unrelated `user` field also counts; that
 * costs a rerun when the Judge model changes, while a missed use would keep a conversation written by the old model.
 */
export const selectsSimulatedUser = (modules: readonly Pick<ModuleFact, "program">[]): boolean =>
  modules.some(({ program }) => program !== undefined && namesSimulatedUser(program));

/** NiceEval behavior that one Eval depends on. A capability the source never uses adds no key. */
export function behaviorIdentity(
  source: readonly (readonly [string, string])[],
  usesSimulatedUser: boolean,
  pi: PiRuntimeIdentity | undefined,
) {
  return {
    evaluationAlgorithm: EVALUATION_ALGORITHM,
    ...(selectsAgentJudge(source) ? { agentJudge: { ...agentJudgeIdentity(), ...pi } } : {}),
    ...(usesSimulatedUser ? { simulatedUser: { behavior: 6, ...pi } } : {}),
    // Behavior 1: a failed Turn from these methods fails the Eval. Earlier results may hold a wrong pass.
    ...(selects(source, /\b(?:sendFile|respondAll)\b|\.\s*respond\b|\{[^{}]*\brespond\b[^{}]*\}\s*=/u)
      ? { failedDrive: { behavior: 1 } }
      : {}),
    ...(selectsOrdinaryJudge(source) ? { ordinaryJudge: ordinaryJudgeIdentity() } : {}),
    ...judgeApiIdentity(source),
    ...(selectsFaithfulness(source) ? { faithfulness: { behavior: FAITHFULNESS_ALGORITHM_REVISION } } : {}),
  };
}
export type BehaviorIdentity = ReturnType<typeof behaviorIdentity>;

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
    // Behavior 1 read every Session. Behavior 2: t.judge() and t.grade() read the main Session.
    ...(callsJudge && uses(/\bnewSession\b/u) ? { attemptJudge: { behavior: 2 } } : {}),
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
