// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { childNodes, syntaxNode, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  identifierName,
  nodesOf,
  objectProperty,
  staticString,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";
import { calledMethod, type EmitDiagnostic, type InlineEvalTest } from "./eval-body.ts";

/** Static text of a prompt. Interpolations split it, so a match never spans an unknown value. */
type PromptSegments = readonly string[];

/** One author call that starts a new Turn; `segments` is undefined when the reply cannot be tied to one static prompt. */
interface Drive {
  readonly call: SyntaxNode;
  readonly block: SyntaxNode;
  readonly session: string;
  readonly segments: PromptSegments | undefined;
}

const DRIVE_METHODS = new Set(["send", "sendFile", "respond", "respondAll"]);

/** Code under these nodes may be skipped, so a later check cannot count on a Turn sent there. */
const MAY_NOT_RUN =
  /^(?:BlockStatement|IfStatement|SwitchCase|(?:Conditional|Logical)Expression|(?:For|While|DoWhile).*Statement)$/u;

type Bindings = ReadonlyMap<string, SyntaxNode>;

function promptSegments(raw: unknown, bindings: Bindings, depth = 0): PromptSegments | undefined {
  const node = unwrap(raw);
  if (node === undefined || depth > 4) return undefined;
  const exact = staticString(node);
  if (exact !== undefined) return [exact];
  if (node.type === "Identifier" && typeof node.name === "string") {
    return promptSegments(bindings.get(node.name), bindings, depth + 1);
  }
  if (node.type === "TemplateLiteral") {
    return nodesOf(node.quasis).flatMap((quasi) => {
      const value = quasi.value;
      return typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string"
        ? [value.cooked]
        : [];
    });
  }
  if (node.type === "BinaryExpression" && node.operator === "+") {
    return [
      ...(promptSegments(node.left, bindings, depth + 1) ?? []),
      ...(promptSegments(node.right, bindings, depth + 1) ?? []),
    ];
  }
  if (node.type === "ObjectExpression") return promptSegments(objectProperty(node, "text")?.value, bindings, depth + 1);
  return undefined;
}

function staticPattern(node: SyntaxNode): RegExp | undefined {
  const regex = node.type === "Literal" ? node.regex : undefined;
  if (typeof regex !== "object" || regex === null || !("pattern" in regex) || !("flags" in regex)) return undefined;
  if (typeof regex.pattern !== "string" || typeof regex.flags !== "string") return undefined;
  try {
    return new RegExp(regex.pattern, regex.flags.replace(/[gy]/gu, ""));
  } catch {
    return undefined;
  }
}

/** The prompt text that already satisfies `matcher`, or undefined when it does not or cannot be decided. */
function satisfiedByPrompt(raw: unknown, segments: PromptSegments, bindings: Bindings): string | undefined {
  const node = unwrap(raw);
  if (node?.type !== "CallExpression") return undefined;
  const args = callArguments(node);
  switch (calleeName(node)) {
    case "includes": {
      const direct = unwrap(args[0]);
      const expected = staticString(
        direct?.type === "Identifier" && typeof direct.name === "string" ? bindings.get(direct.name) : direct,
      );
      if (expected === undefined || expected === "") return undefined;
      return segments.some((segment) => segment.includes(expected)) ? expected : undefined;
    }
    case "pattern": {
      const literal = unwrap(args[0]);
      const expression = literal === undefined ? undefined : staticPattern(literal);
      if (expression === undefined) return undefined;
      // An anchor would match the edge of a segment instead of the edge of the prompt.
      if (segments.length > 1 && /[$^]/u.test(expression.source)) return undefined;
      for (const segment of segments) {
        const text = expression.exec(segment)?.[0];
        if (text !== undefined && text !== "") return text;
      }
      return undefined;
    }
    case "and": {
      const texts = args.map((arg) => satisfiedByPrompt(arg, segments, bindings));
      return texts.every((text) => text !== undefined) ? texts[0] : undefined;
    }
    case "or":
      return args.map((arg) => satisfiedByPrompt(arg, segments, bindings)).find((text) => text !== undefined);
    default:
      return undefined;
  }
}

/** `t` and `t.main` are the same Session; every other Session is named by its variable. */
function sessionKey(raw: unknown, contextParam: string): string | undefined {
  const node = unwrap(raw);
  if (node?.type === "MemberExpression") {
    return identifierName(node.object) === contextParam && uncomputedMemberProperty(node) === "main"
      ? contextParam
      : undefined;
  }
  return identifierName(node);
}

/**
 * Finds checks on a Turn's reply that the same Turn's own prompt already satisfies.
 * An Agent that only repeats the prompt passes such a check. Facts told in an earlier
 * Turn stay unreported, because recalling them is what a memory Eval measures.
 */
export function lintAnswerInPrompt(input: {
  readonly eval: InlineEvalTest;
  readonly topLevelConsts: Bindings;
  readonly emit: EmitDiagnostic;
}): void {
  const { test, contextParam } = input.eval;
  if (contextParam === undefined) return;

  const bindings = new Map(input.topLevelConsts);
  const assigned = new Map<string, number>();
  const drives: Drive[] = [];
  const checks: { readonly call: SyntaxNode; readonly blocks: readonly SyntaxNode[] }[] = [];

  const visit = (node: SyntaxNode, blocks: readonly SyntaxNode[]): void => {
    if (node.type === "VariableDeclarator" || node.type === "AssignmentExpression") {
      const name = identifierName(node.type === "VariableDeclarator" ? node.id : node.left);
      const value = unwrap(node.type === "VariableDeclarator" ? node.init : node.right);
      if (name !== undefined && value !== undefined) {
        assigned.set(name, (assigned.get(name) ?? 0) + 1);
        bindings.set(name, value);
      }
    }
    const called = calledMethod(node);
    if (called !== undefined) {
      const args = callArguments(node);
      if (DRIVE_METHODS.has(called.method)) {
        const options = unwrap(args[1]);
        // A simulated user adds Turns after this prompt, and unknown options may name one.
        const singleTurn =
          called.method === "send" &&
          (args.length === 1 ||
            (options?.type === "ObjectExpression" &&
              objectProperty(options, "user") === undefined &&
              nodesOf(options.properties).every((property) => property.type === "Property")));
        drives.push({
          call: node,
          block: blocks.at(-1) ?? test,
          session: sessionKey(called.receiver, contextParam) ?? "",
          segments: singleTurn ? promptSegments(args[0], bindings) : undefined,
        });
      } else if ((called.method === "check" || called.method === "require") && args.length >= 2) {
        checks.push({ call: node, blocks });
      }
    }
    const nested = MAY_NOT_RUN.test(node.type) ? [...blocks, node] : blocks;
    for (const child of childNodes(node)) visit(child, nested);
  };
  visit(test, []);
  for (const [name, count] of assigned) if (count > 1) bindings.delete(name);

  const awaitedDrive = (raw: unknown): Drive | undefined => {
    let node = unwrap(raw);
    if (node?.type === "Identifier" && typeof node.name === "string") node = unwrap(bindings.get(node.name));
    if (node?.type !== "AwaitExpression") return undefined;
    const call = unwrap(node.argument);
    return drives.find((drive) => drive.call === call);
  };

  /** The one drive whose reply `raw` reads, when source order alone decides it. */
  const replyDrive = (raw: unknown, check: SyntaxNode, blocks: readonly SyntaxNode[]): Drive | undefined => {
    let node = unwrap(raw);
    if (node?.type === "Identifier" && typeof node.name === "string") node = unwrap(bindings.get(node.name));
    if (node?.type !== "MemberExpression" || uncomputedMemberProperty(node) !== "reply") return undefined;
    const turn = awaitedDrive(node.object);
    if (turn !== undefined) return turn;
    const session = sessionKey(node.object, contextParam);
    if (session === undefined) return undefined;
    const latest = drives.filter((drive) => drive.session === session && drive.call.start < check.start).at(-1);
    return latest !== undefined && blocks.includes(latest.block) ? latest : undefined;
  };

  for (const { call, blocks } of checks) {
    const [subject, matcher] = callArguments(call);
    if (!syntaxNode(matcher)) continue;
    const segments = replyDrive(subject, call, blocks)?.segments;
    if (segments === undefined) continue;
    const text = satisfiedByPrompt(matcher, segments, bindings);
    if (text === undefined) continue;
    input.emit(
      matcher.start,
      `This check looks for ${JSON.stringify(text)}, which the prompt of the same Turn already contains.`,
      "Check something the Agent has to work out, such as a computed value, a file, or a tool result, so repeating the prompt cannot pass.",
    );
  }
}
