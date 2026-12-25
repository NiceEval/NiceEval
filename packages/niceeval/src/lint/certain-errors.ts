// @concord-file
// @concord-implements docs/feature/experiments/cli/README.md#preflight

import { AUTHOR_SURFACE, type AuthorMemberRole } from "../runner/interaction-log/author-surface.ts";
import { childNodes, sourcePosition, syntaxNode, walkSyntax, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  collectTopLevelConsts,
  defaultExportNode,
  fluentMethodChain,
  identifierName,
  nodesOf,
  objectProperty,
  parseLintSource,
  staticString,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";
import { LINT_RULES, type LintDiagnostic, type LintRuleId } from "./catalog.ts";
import { calledMethod, isFunctionNode } from "./eval-body.ts";
import { isSuppressed, parseSuppressions } from "./suppressions.ts";

type ReceiverKind = "context" | "session" | "turn" | "sandbox" | "turnSandbox";

const members = (surface: Readonly<Record<string, AuthorMemberRole>>, role: AuthorMemberRole): ReadonlySet<string> =>
  new Set(Object.keys(surface).filter((name) => surface[name] === role));

/** Every method that registers an Assertion, by receiver, read from the author surface the runtime uses. */
const ASSERTION_METHODS: Readonly<Record<ReceiverKind, ReadonlySet<string>>> = {
  context: members(AUTHOR_SURFACE.context, "scope-grading"),
  session: members(AUTHOR_SURFACE.session, "scope-grading"),
  turn: members(AUTHOR_SURFACE.turn, "scope-grading"),
  sandbox: members(AUTHOR_SURFACE.sandbox, "grading"),
  turnSandbox: members(AUTHOR_SURFACE.turnSandbox, "grading"),
};
const DRIVE_METHODS = members(AUTHOR_SURFACE.session, "turn");
/** Configuration that leaves an Assertion without a use. Any other chained method may give it one. */
const NAMING_METHODS = new Set(["label", "group"]);

/**
 * Finds the statements in one Eval entry file that make every Attempt reaching the end of `test(t)`
 * `errored`. It stays silent whenever the source leaves any doubt.
 */
export function findCertainErrors(input: {
  readonly absolutePath: string;
  readonly file: string;
  readonly source: string;
  /** Whether a function that receives `t` as an argument could call `t.skip()`. */
  readonly helpersMaySkip: boolean;
}): readonly LintDiagnostic[] {
  let parsed: ReturnType<typeof parseLintSource>;
  try {
    parsed = parseLintSource(input.absolutePath, input.source);
  } catch {
    // Discovery already loaded this file, so its syntax is not what would fail.
    return [];
  }
  const definition = soleDefinition(parsed.program);
  if (definition === undefined) return [];
  const suppressions = parseSuppressions(input.source, parsed.comments);
  return checkTest(definition, input.helpersMaySkip).flatMap(({ ruleId, offset, message, suggestion }) => {
    const { line, column } = sourcePosition(input.source, offset);
    if (isSuppressed(suppressions, line, ruleId)) return [];
    const rule = LINT_RULES.find(({ id }) => id === ruleId)!;
    return [
      { ruleId, severity: "error", file: input.file, line, column, message, suggestion, tasteRef: rule.tasteRef },
    ];
  });
}

interface Definition {
  readonly kind: "pass" | "score";
  readonly body: SyntaxNode;
  readonly context: string;
}

/** The file's only Eval: `export default defineEval({ ..., test(t) { ... } })`, imported from `niceeval`. */
function soleDefinition(program: SyntaxNode): Definition | undefined {
  const exported = unwrap(defaultExportNode(program)?.declaration);
  const name = identifierName(exported);
  const call = name === undefined ? exported : collectTopLevelConsts(program).get(name);
  if (call?.type !== "CallExpression") return undefined;
  const factory = importedFromNiceEval(program, identifierName(call.callee));
  if (factory !== "defineEval" && factory !== "defineScoreEval") return undefined;
  const config = unwrap(callArguments(call)[0]);
  if (config?.type !== "ObjectExpression") return undefined;
  const property = objectProperty(config, "test");
  const test = unwrap(property?.value);
  if (property === undefined || test === undefined || !isFunctionNode(test) || test.generator === true)
    return undefined;
  // A later spread or a computed key may replace `test`.
  const later = nodesOf(config.properties).filter(({ start }) => start > property.start);
  if (later.some((item) => item.type === "SpreadElement" || item.computed === true)) return undefined;
  const context = identifierName(nodesOf(test.params)[0]);
  const body = syntaxNode(test.body) ? test.body : undefined;
  if (context === undefined || body?.type !== "BlockStatement") return undefined;
  return { kind: factory === "defineScoreEval" ? "score" : "pass", body, context };
}

function importedFromNiceEval(program: SyntaxNode, local: string | undefined): string | undefined {
  if (local === undefined) return undefined;
  for (const statement of nodesOf(program.body)) {
    if (statement.type !== "ImportDeclaration" || staticString(statement.source) !== "niceeval") continue;
    for (const specifier of nodesOf(statement.specifiers)) {
      if (specifier.type === "ImportSpecifier" && identifierName(specifier.local) === local) {
        return identifierName(specifier.imported);
      }
    }
  }
  return undefined;
}

interface Finding {
  readonly ruleId: LintRuleId;
  readonly offset: number;
  readonly message: string;
  readonly suggestion: string;
}

function checkTest({ kind, body, context }: Definition, helpersMaySkip: boolean): readonly Finding[] {
  const maySkip = (node: SyntaxNode) => reachesSkip(node, context, helpersMaySkip);
  const mayEndEarly = (node: SyntaxNode) => containsReturn(node) || maySkip(node);
  // Skipping ignores missing uses, wherever the skip is.
  if (kind === "score" && maySkip(body)) return [];
  const findings: Finding[] = [];

  /** Follows the statements that always run, in order. Returns false once the test may have ended. */
  const follow = (block: SyntaxNode, outer: ReadonlyMap<string, ReceiverKind>): boolean => {
    const receivers = new Map(outer);
    const statements = nodesOf(block.body);
    // A declaration hides the outer name in the whole block, also before the declaration.
    for (const name of statements.flatMap(declaredNames)) receivers.delete(name);
    for (const statement of statements) {
      if (statement.type === "ThrowStatement") return false;
      if (statement.type === "BlockStatement") {
        if (!follow(statement, receivers)) return false;
        continue;
      }
      if (statement.type === "TryStatement" && !syntaxNode(statement.handler) && syntaxNode(statement.finalizer)) {
        // A return in `finally` discards whatever the block threw.
        if (containsReturn(statement.finalizer) || !syntaxNode(statement.block)) return false;
        if (!follow(statement.block, receivers) || !follow(statement.finalizer, receivers)) return false;
        continue;
      }
      if (mayEndEarly(statement)) return false;
      if (statement.type === "VariableDeclaration" && statement.kind === "const") {
        for (const item of nodesOf(statement.declarations)) {
          const name = identifierName(item.id);
          const receiver = receiverKind(item.init, receivers);
          if (name !== undefined && receiver !== undefined) receivers.set(name, receiver);
        }
      }
      if (statement.type === "ExpressionStatement") {
        const finding = checkStatement(statement, kind, receivers);
        if (finding !== undefined) findings.push(finding);
      }
    }
    return true;
  };
  follow(body, new Map([[context, "context"]]));
  return findings;
}

function checkStatement(
  statement: SyntaxNode,
  kind: "pass" | "score",
  receivers: ReadonlyMap<string, ReceiverKind>,
): Finding | undefined {
  let expression = unwrap(statement.expression, false);
  if (expression?.type === "AwaitExpression") expression = unwrap(expression.argument, false);
  // `a?.check()` may not run at all.
  if (expression?.type !== "CallExpression" || hasOptionalLink(expression)) return undefined;
  const chain = fluentMethodChain(expression);
  // The chain starts at the innermost call; `t.newSession().check()` registers on its second link.
  const start = chain.findIndex((link) => {
    const receiver = receiverKind(link.receiver, receivers);
    return receiver !== undefined && registers(receiver, link.method, kind);
  });
  const root = chain[start];
  if (root === undefined) return undefined;
  const rest = chain.slice(start + 1).map(({ method }) => method);
  if (kind === "pass") {
    const scores = root.method === "score" || (rest.includes("score") && rest.every(isHandleMethod));
    if (!scores) return undefined;
    return {
      ruleId: "assertion/score-in-pass-eval",
      offset: expression.start,
      message: ".score() is not available in defineEval, so every Attempt that reaches it is errored.",
      suggestion: "Use defineScoreEval for a scored Eval, or remove .score().",
    };
  }
  if (!rest.every((method) => NAMING_METHODS.has(method))) return undefined;
  return {
    ruleId: "assertion/score-eval-dangling-check",
    offset: expression.start,
    message: `${root.method}() does not say how its result is used, so every Attempt that finishes is errored.`,
    suggestion: "Add .score(points), .gate() or .require(), or .recordOnly() when it should not affect the result.",
  };
}

const HANDLE_METHODS = new Set([...NAMING_METHODS, "score", "gate", "optional"]);
const isHandleMethod = (method: string): boolean => HANDLE_METHODS.has(method);

function registers(receiver: ReceiverKind, method: string, kind: "pass" | "score"): boolean {
  if (receiver === "context" && method === "score") return kind === "pass";
  // `require()` is a use by itself.
  return method !== "require" && ASSERTION_METHODS[receiver].has(method);
}

/** What an expression certainly evaluates to, or `undefined`. */
function receiverKind(raw: unknown, receivers: ReadonlyMap<string, ReceiverKind>): ReceiverKind | undefined {
  const node = unwrap(raw, false);
  if (node === undefined) return undefined;
  const name = identifierName(node);
  if (name !== undefined) return receivers.get(name);
  if (node.type === "MemberExpression" && node.optional !== true) {
    const owner = receiverKind(node.object, receivers);
    const member = uncomputedMemberProperty(node);
    if (member === "main" && owner === "context") return "session";
    if (member === "sandbox" && owner === "context") return "sandbox";
    if (member === "sandbox" && owner === "turn") return "turnSandbox";
    return undefined;
  }
  const awaited = node.type === "AwaitExpression" ? unwrap(node.argument, false) : undefined;
  const called = calledMethod(awaited ?? node);
  if (called === undefined || hasOptionalLink(awaited ?? node)) return undefined;
  const owner = receiverKind(called.receiver, receivers);
  if (awaited === undefined) return owner === "context" && called.method === "newSession" ? "session" : undefined;
  return (owner === "context" || owner === "session") && DRIVE_METHODS.has(called.method) ? "turn" : undefined;
}

function hasOptionalLink(expression: SyntaxNode): boolean {
  let node: SyntaxNode | undefined = expression;
  while (node !== undefined) {
    if (node.optional === true || node.type === "ChainExpression") return true;
    const inner: unknown =
      node.type === "CallExpression" ? node.callee : node.type === "MemberExpression" ? node.object : undefined;
    node = unwrap(inner, false);
  }
  return false;
}

function containsReturn(node: SyntaxNode): boolean {
  if (node.type === "ReturnStatement") return true;
  return !isFunctionNode(node) && childNodes(node).some(containsReturn);
}

/** True when the source may call `t.skip()`, or uses `t` in a way that hides whether it does. */
function reachesSkip(node: SyntaxNode, context: string, helpersMaySkip: boolean): boolean {
  const visit = (current: SyntaxNode): boolean => {
    if (current.type === "Identifier") return current.name === context || current.name === "arguments";
    if (current.type === "MemberExpression" && identifierName(current.object) === context) {
      const member = uncomputedMemberProperty(current);
      return member === undefined || member === "skip";
    }
    // Names of members and properties are not uses of a variable.
    if (current.type === "MemberExpression" && current.computed !== true) {
      return syntaxNode(current.object) && visit(current.object);
    }
    if (current.type === "Property" && current.computed !== true && current.shorthand !== true) {
      return syntaxNode(current.value) && visit(current.value);
    }
    if (current.type === "CallExpression" && !helpersMaySkip) {
      const others = callArguments(current).filter((argument) => identifierName(argument) !== context);
      return (syntaxNode(current.callee) && visit(current.callee)) || others.some(visit);
    }
    return childNodes(current).some(visit);
  };
  return visit(node);
}

function declaredNames(statement: SyntaxNode): readonly string[] {
  if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") {
    const name = identifierName(statement.id);
    return name === undefined ? [] : [name];
  }
  if (statement.type !== "VariableDeclaration") return [];
  const names: string[] = [];
  for (const item of nodesOf(statement.declarations)) {
    if (!syntaxNode(item.id)) continue;
    walkSyntax(item.id, (node) => {
      const name = identifierName(node);
      if (name !== undefined) names.push(name);
    });
  }
  return names;
}
