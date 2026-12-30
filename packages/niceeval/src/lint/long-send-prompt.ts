// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { childNodes, type SyntaxNode } from "../runner/source-normalization.ts";
import { callArguments, identifierName, nodesOf, objectProperty, staticString, unwrap } from "./ast-utils.ts";
import { calledMethod, type EmitDiagnostic, type InlineEvalTest } from "./eval-body.ts";

/** Maximum word-equivalent units (~15 words / ~30 CJK chars) allowed before warning about an oversized prompt. */
export const LONG_SEND_PROMPT_LIMIT = 15;

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const NON_CJK_WORD = /[\p{L}\p{N}]+(?:['_-][\p{L}\p{N}]+)*/gu;
const TRIM_METHODS = new Set(["trim", "trimStart", "trimEnd"]);

type Bindings = ReadonlyMap<string, SyntaxNode>;

export interface ExtractedPrompt {
  readonly segments: readonly string[];
  readonly exact: boolean;
}

/**
 * Counts prompt length in word-equivalent units: CJK characters are counted at
 * word density (`Math.ceil(cjkCount / 2)`), plus each remaining alphanumeric word.
 */
export function countPromptUnits(text: string): number {
  let cjkCount = 0;
  const withoutCjk = text.replace(CJK_CHAR, () => {
    cjkCount += 1;
    return " ";
  });
  const nonCjkWords = withoutCjk.match(NON_CJK_WORD)?.length ?? 0;
  return Math.ceil(cjkCount / 2) + nonCjkWords;
}

export function extractStaticPrompt(raw: unknown, bindings: Bindings, depth = 0): ExtractedPrompt | undefined {
  const node = unwrap(raw);
  if (node === undefined || depth > 6) return undefined;

  const exact = staticString(node);
  if (exact !== undefined) return { segments: [exact], exact: true };

  if (node.type === "Identifier" && typeof node.name === "string") {
    return extractStaticPrompt(bindings.get(node.name), bindings, depth + 1);
  }

  if (node.type === "TemplateLiteral") {
    const quasis = nodesOf(node.quasis);
    const expressions = nodesOf(node.expressions);
    const segments: string[] = [];
    let allExact = true;
    for (let i = 0; i < quasis.length; i++) {
      const value = quasis[i]?.value;
      const cooked =
        typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string"
          ? value.cooked
          : "";
      if (cooked.length > 0) segments.push(cooked);
      if (i < expressions.length) {
        const expr = extractStaticPrompt(expressions[i], bindings, depth + 1);
        if (expr !== undefined) {
          segments.push(...expr.segments);
          if (!expr.exact) allExact = false;
        } else {
          allExact = false;
        }
      }
    }
    if (allExact) return { segments: [segments.join("")], exact: true };
    return segments.length > 0 ? { segments, exact: false } : undefined;
  }

  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = extractStaticPrompt(node.left, bindings, depth + 1);
    const right = extractStaticPrompt(node.right, bindings, depth + 1);
    if (left === undefined && right === undefined) return undefined;
    if (left?.exact === true && right?.exact === true) {
      return { segments: [(left.segments[0] ?? "") + (right.segments[0] ?? "")], exact: true };
    }
    return {
      segments: [...(left?.segments ?? []), ...(right?.segments ?? [])],
      exact: false,
    };
  }

  if (node.type === "CallExpression") {
    const called = calledMethod(node);
    if (called === undefined) return undefined;
    const args = callArguments(node);
    if (TRIM_METHODS.has(called.method) && args.length === 0) {
      return extractStaticPrompt(called.receiver, bindings, depth + 1);
    }
    if (called.method === "join") {
      let receiver = unwrap(called.receiver);
      if (receiver?.type === "Identifier" && typeof receiver.name === "string") {
        receiver = unwrap(bindings.get(receiver.name));
      }
      if (receiver?.type !== "ArrayExpression") return undefined;
      const separator = args.length === 0 ? "," : staticString(args[0]);
      const segments: string[] = [];
      let allExact = separator !== undefined;
      for (const element of nodesOf(receiver.elements)) {
        if (element.type === "SpreadElement") {
          allExact = false;
          continue;
        }
        const extracted = extractStaticPrompt(element, bindings, depth + 1);
        if (extracted !== undefined) {
          segments.push(...extracted.segments);
          if (!extracted.exact) allExact = false;
        } else {
          allExact = false;
        }
      }
      if (allExact && separator !== undefined) {
        return { segments: [segments.join(separator)], exact: true };
      }
      return segments.length > 0 ? { segments, exact: false } : undefined;
    }
    return undefined;
  }

  if (node.type === "ObjectExpression") {
    return extractStaticPrompt(objectProperty(node, "text")?.value, bindings, depth + 1);
  }

  return undefined;
}

/**
 * Warns when a static prompt passed to `send(...)` exceeds 15 word-equivalent units
 * (~15 words / ~30 CJK chars), which often indicates a packed specification or
 * implementation leakage.
 */
export function lintLongSendPrompt(input: {
  readonly eval: InlineEvalTest;
  readonly topLevelConsts: Bindings;
  readonly emit: EmitDiagnostic;
}): void {
  const bindings = new Map(input.topLevelConsts);
  const assigned = new Map<string, number>();
  const sendCalls: SyntaxNode[] = [];

  const visit = (node: SyntaxNode): void => {
    if (node.type === "VariableDeclarator") {
      const name = identifierName(node.id);
      if (name !== undefined) {
        assigned.set(name, (assigned.get(name) ?? 0) + 1);
        const value = unwrap(node.init);
        if (value !== undefined) bindings.set(name, value);
        else bindings.delete(name);
      }
    } else if (node.type === "AssignmentExpression") {
      const name = identifierName(node.left);
      if (name !== undefined) {
        assigned.set(name, (assigned.get(name) ?? 0) + 1);
        const value = unwrap(node.right);
        if (value !== undefined) bindings.set(name, value);
        else bindings.delete(name);
      }
    }

    const called = calledMethod(node);
    if (called?.method === "send" && callArguments(node).length >= 1) {
      sendCalls.push(node);
    }

    for (const child of childNodes(node)) visit(child);
  };

  visit(input.eval.test);
  for (const [name, count] of assigned) {
    if (count > 1) bindings.delete(name);
  }

  for (const call of sendCalls) {
    const firstArg = callArguments(call)[0];
    const extracted = extractStaticPrompt(firstArg, bindings);
    if (extracted === undefined) continue;
    const count = countPromptUnits(extracted.segments.join(" "));
    if (count <= LONG_SEND_PROMPT_LIMIT) continue;
    input.emit(
      call.start,
      `t.send() prompt has ${count} word-equivalent units (limit ${LONG_SEND_PROMPT_LIMIT}: ~${LONG_SEND_PROMPT_LIMIT} words / ~${LONG_SEND_PROMPT_LIMIT * 2} CJK chars), which may pack a specification or leak implementation details into one turn.`,
      'Keep t.send() close to a short natural user message (~15 words / ~30 CJK chars). Move environment conventions to Sandbox AGENTS.md or config, use t.user() for multi-turn clarification, or add "// niceeval-lint-disable-next-line taste/long-send-prompt -- <reason>" if a longer prompt is intentional.',
    );
  }
}
