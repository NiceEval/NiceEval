// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import {
  childNodes,
  parseSource,
  SourceParseError,
  sourcePosition,
  syntaxNode,
  type SyntaxNode,
} from "../runner/source-normalization.ts";
import { compareDiagnostics, ruleMeta, type LintDiagnostic, type LintRuleId } from "./catalog.ts";
import { isSuppressed, parseSuppressions, type SuppressionIndex } from "./suppressions.ts";

export type LintFileKind = "eval" | "experiment";

export interface LintSourceInput {
  readonly file: string;
  readonly kind: LintFileKind;
  readonly source: string;
  readonly enabledRules: ReadonlySet<LintRuleId>;
}

const DIRECT_DEFINITION_CALLEES = new Set([
  "defineEval",
  "defineScoreEval",
  "defineDataset",
  "defineScoreDataset",
  "defineExperiment",
  "defineEvalGroup",
]);

const SCORE_DEFINITION_CALLEES = new Set(["defineScoreEval", "defineScoreDataset"]);
const EVAL_DEFINITION_CALLEES = new Set(["defineEval", "defineScoreEval", "defineDataset", "defineScoreDataset"]);

const ASSERTION_ROOT_METHODS = new Set([
  "check",
  "judge",
  "grade",
  "closeQA",
  "calledTool",
  "notCalledTool",
  "maxTokens",
  "maxCost",
  "succeeded",
  "noChanges",
  "changedOnlyWithin",
  "unchangedWithin",
  "fileChanged",
  "fileDeleted",
  "notInDiff",
  "accessedWorkspace",
  "didNotAccessWorkspace",
]);

const LOOP_ASSERTION_METHODS = new Set(["judge", "grade", "closeQA"]);
const SANDBOX_EXEC_METHODS = new Set(["exec", "run", "shell"]);

const USAGE_IDENTIFIER_PATTERN =
  /^(?:totalTokens|inputTokens|outputTokens|reasoningTokens|cachedInputTokens|cacheReadTokens|cacheWriteTokens|tokens|cost|costUsd|totalCost|totalCostUsd)$/iu;

const REDUNDANT_SUCCEEDED_LABEL =
  /^(?:turn\s*\d*\s*)?(?:succeeded|success|passed|ok|completed|成功|通过|执行成功|正常完成|顺利完成)$/iu;

const JUDGE_PROTOCOL_PATTERN =
  /(?:Y\s*当且仅当|否则判\s*N|判\s*N(?:\b|[\s，。；,.])|回复\s*[YN](?:\b|[\s，。；,.])|输出\s*[YN](?:\b|[\s，。；,.])|\banswer\s+(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b|\breply\s+(?:with\s+)?(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b|\brespond\s+(?:with\s+)?(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b|\boutput\s+(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b)/iu;

const TIMING_VARIABLE_PATTERN = /(?:start|started|begin|elapsed|duration|time|ms|t0|t1|end|ended)/iu;
const GIT_DIFF_COMMAND_PATTERN = /^\s*(?:cd\s+[^&;]+\s*&&\s*)?git\s+(?:status|diff)\b/u;

function nodesOf(value: unknown): SyntaxNode[] {
  return Array.isArray(value) ? value.filter(syntaxNode) : [];
}

function unwrap(raw: unknown): SyntaxNode | undefined {
  let current = syntaxNode(raw) ? raw : undefined;
  while (current !== undefined) {
    if (
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ChainExpression"
    ) {
      current = syntaxNode(current.expression) ? current.expression : undefined;
      continue;
    }
    return current;
  }
  return undefined;
}

function identifierName(raw: unknown): string | undefined {
  const node = unwrap(raw);
  return node?.type === "Identifier" && typeof node.name === "string" ? node.name : undefined;
}

function memberProperty(node: SyntaxNode): string | undefined {
  if (node.type !== "MemberExpression" || node.computed === true) return undefined;
  return identifierName(node.property);
}

function staticString(raw: unknown): string | undefined {
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    const expressions = nodesOf(node.expressions);
    const quasis = nodesOf(node.quasis);
    if (expressions.length === 0 && quasis.length === 1) {
      const value = quasis[0]?.value;
      if (typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string") {
        return value.cooked;
      }
    }
  }
  return undefined;
}

function staticStringHead(raw: unknown): string | undefined {
  const exact = staticString(raw);
  if (exact !== undefined) return exact;
  const node = unwrap(raw);
  if (node?.type === "TemplateLiteral") {
    const first = nodesOf(node.quasis)[0];
    const value = first?.value;
    if (typeof value === "object" && value !== null && "cooked" in value && typeof value.cooked === "string") {
      return value.cooked;
    }
  }
  return undefined;
}

function isZeroLiteral(raw: unknown): boolean {
  const node = unwrap(raw);
  return node?.type === "Literal" && node.value === 0;
}

function isBooleanLiteral(raw: unknown): boolean {
  const node = unwrap(raw);
  return node?.type === "Literal" && typeof node.value === "boolean";
}

function callArguments(node: SyntaxNode): SyntaxNode[] {
  return nodesOf(node.arguments);
}

interface FluentChainLink {
  readonly method: string;
  readonly call: SyntaxNode;
  readonly receiver: SyntaxNode | undefined;
}

/**
 * Unwinds a fluent method call chain `root.a().b().c()` from root-most call
 * to outer-most call.
 */
function fluentMethodChain(callNode: SyntaxNode): readonly FluentChainLink[] {
  const links: FluentChainLink[] = [];
  let current: SyntaxNode | undefined = callNode;
  while (current !== undefined && current.type === "CallExpression") {
    const callee = unwrap(current.callee);
    if (callee === undefined || callee.type !== "MemberExpression") break;
    const method = memberProperty(callee);
    if (method === undefined) break;
    const receiver = unwrap(callee.object);
    links.push({ method, call: current, receiver });
    current = receiver?.type === "CallExpression" ? receiver : undefined;
  }
  links.reverse();
  return links;
}

function calleeName(callNode: SyntaxNode): string | undefined {
  const callee = unwrap(callNode.callee);
  if (callee === undefined) return undefined;
  if (callee.type === "Identifier" && typeof callee.name === "string") return callee.name;
  if (callee.type === "MemberExpression") return memberProperty(callee);
  return undefined;
}

function hasUsageSegment(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Identifier" && typeof node.name === "string") {
    return USAGE_IDENTIFIER_PATTERN.test(node.name) || node.name === "usage";
  }
  if (node.type === "MemberExpression") {
    const prop = memberProperty(node);
    if (prop !== undefined && (USAGE_IDENTIFIER_PATTERN.test(prop) || prop === "usage")) return true;
    return hasUsageSegment(node.object);
  }
  return false;
}

function isUsageExpression(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Identifier" && typeof node.name === "string") {
    return USAGE_IDENTIFIER_PATTERN.test(node.name);
  }
  if (node.type === "MemberExpression") {
    const prop = memberProperty(node);
    if (prop !== undefined && USAGE_IDENTIFIER_PATTERN.test(prop)) return true;
    return memberProperty(node) !== undefined && hasUsageSegment(node.object);
  }
  return false;
}

function isFilterDotLength(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined || node.type !== "MemberExpression" || memberProperty(node) !== "length") return false;
  const target = unwrap(node.object);
  if (target === undefined || target.type !== "CallExpression") return false;
  const callee = unwrap(target.callee);
  return callee !== undefined && callee.type === "MemberExpression" && memberProperty(callee) === "filter";
}

function isWaitingComparison(node: SyntaxNode): boolean {
  let found = false;
  const scan = (current: SyntaxNode): void => {
    if (found) return;
    if (current.type === "BinaryExpression" && (current.operator === "===" || current.operator === "==")) {
      const left = unwrap(current.left);
      const right = unwrap(current.right);
      const leftIsStatus = left?.type === "MemberExpression" && memberProperty(left) === "status";
      const rightIsStatus = right?.type === "MemberExpression" && memberProperty(right) === "status";
      if ((leftIsStatus && staticString(right) === "waiting") || (rightIsStatus && staticString(left) === "waiting")) {
        found = true;
        return;
      }
    }
    for (const child of childNodes(current)) scan(child);
  };
  scan(node);
  return found;
}

function containsLoopAssertion(body: SyntaxNode): boolean {
  let found = false;
  const scan = (node: SyntaxNode): void => {
    if (found) return;
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      return;
    }
    if (node.type === "CallExpression") {
      const chain = fluentMethodChain(node);
      const root = chain[0];
      if (root !== undefined) {
        if (LOOP_ASSERTION_METHODS.has(root.method)) {
          found = true;
          return;
        }
        if (
          root.method === "check" &&
          chain.some((link) => link.method === "score" || link.method === "gate" || link.method === "require")
        ) {
          found = true;
          return;
        }
      }
    }
    for (const child of childNodes(node)) scan(child);
  };
  if (body.type === "BlockStatement") {
    for (const stmt of nodesOf(body.body)) scan(stmt);
  } else {
    scan(body);
  }
  return found;
}

function isStaticTableArray(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined || node.type !== "ArrayExpression") return false;
  const elements = nodesOf(node.elements);
  if (elements.length === 0) return false;
  if (elements.length >= 2) return true;
  const first = unwrap(elements[0]);
  return first?.type === "ObjectExpression" || first?.type === "ArrayExpression";
}

function isSandboxExecCall(callNode: SyntaxNode): boolean {
  const callee = unwrap(callNode.callee);
  if (callee === undefined || callee.type !== "MemberExpression") return false;
  const method = memberProperty(callee);
  if (method === undefined || !SANDBOX_EXEC_METHODS.has(method)) return false;
  const receiver = unwrap(callee.object);
  return receiver !== undefined && receiver.type === "MemberExpression" && memberProperty(receiver) === "sandbox";
}

function isDateNowCall(node: SyntaxNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  return (
    callee !== undefined &&
    callee.type === "MemberExpression" &&
    identifierName(callee.object) === "Date" &&
    memberProperty(callee) === "now"
  );
}

function isPerformanceNowCall(node: SyntaxNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  return (
    callee !== undefined &&
    callee.type === "MemberExpression" &&
    identifierName(callee.object) === "performance" &&
    memberProperty(callee) === "now"
  );
}

function isEvalTestProperty(prop: SyntaxNode): boolean {
  if (prop.type !== "Property" || prop.computed === true) return false;
  const key = prop.key;
  if (!syntaxNode(key)) return false;
  if (key.type === "Identifier" && key.name === "test") return true;
  return key.type === "Literal" && key.value === "test";
}

interface WalkContext {
  readonly inScoreEval: boolean;
  readonly inTestFn: boolean;
  readonly staticArrays: ReadonlySet<string>;
}

/**
 * Pure single-file AST linter for Eval and Experiment source files.
 */
export function lintSourceFile(input: LintSourceInput): readonly LintDiagnostic[] {
  let program: SyntaxNode;
  let suppressions: SuppressionIndex;
  try {
    const parsed = parseSource(input.file, input.source);
    program = parsed.program;
    suppressions = parseSuppressions(input.source, parsed.comments);
  } catch (error) {
    if (error instanceof SourceParseError) {
      return [
        {
          ruleId: "lint/parse-error",
          severity: "error",
          file: input.file,
          line: error.line,
          column: error.column,
          message: `Syntax error while parsing file: ${error.message}`,
          suggestion: "Fix the syntax error before running niceeval lint.",
          tasteRef: "T-13",
        },
      ];
    }
    throw error;
  }

  const diagnostics: LintDiagnostic[] = [];
  const reportedChains = new WeakSet<SyntaxNode>();

  const emit = (ruleId: LintRuleId, offset: number, message: string, suggestion: string): void => {
    if (!input.enabledRules.has(ruleId)) return;
    const { line, column } = sourcePosition(input.source, offset);
    if (isSuppressed(suppressions, line, ruleId)) return;
    const meta = ruleMeta(ruleId);
    diagnostics.push({
      ruleId,
      severity: meta.defaultSeverity,
      file: input.file,
      line,
      column,
      message,
      suggestion,
      tasteRef: meta.tasteRef,
    });
  };

  const topLevelStatements = nodesOf(program.body);
  const topLevelConstInits = new Map<string, SyntaxNode>();
  const topLevelStaticArrays = new Set<string>();

  for (const stmt of topLevelStatements) {
    const decl = stmt.type === "ExportNamedDeclaration" && syntaxNode(stmt.declaration) ? stmt.declaration : stmt;
    if (decl.type === "VariableDeclaration" && decl.kind === "const") {
      for (const item of nodesOf(decl.declarations)) {
        const name = identifierName(item.id);
        const init = unwrap(item.init);
        if (name !== undefined && init !== undefined) {
          topLevelConstInits.set(name, init);
          if (isStaticTableArray(init)) topLevelStaticArrays.add(name);
        }
      }
    }
  }

  // Rule: taste/wrapped-definition (both eval and experiment entries)
  for (const stmt of topLevelStatements) {
    if (stmt.type !== "ExportDefaultDeclaration") continue;
    const rawDecl = unwrap(stmt.declaration);
    const resolvedDecl =
      rawDecl?.type === "Identifier" && typeof rawDecl.name === "string"
        ? (topLevelConstInits.get(rawDecl.name) ?? rawDecl)
        : rawDecl;
    if (resolvedDecl?.type !== "CallExpression") continue;
    const callee = unwrap(resolvedDecl.callee);
    let direct = false;
    if (callee?.type === "Identifier" && typeof callee.name === "string") {
      direct = DIRECT_DEFINITION_CALLEES.has(callee.name);
    } else if (callee?.type === "MemberExpression") {
      const prop = memberProperty(callee);
      direct = prop !== undefined && (DIRECT_DEFINITION_CALLEES.has(prop) || prop === "map");
    }
    if (!direct) {
      const targetName = calleeName(resolvedDecl) ?? "factory";
      const expected =
        input.kind === "experiment" ? "defineExperiment({...})" : "defineEval({...}) or defineScoreEval({...})";
      emit(
        "taste/wrapped-definition",
        stmt.start,
        `Default export wraps the ${input.kind} definition inside ${targetName}(...).`,
        `Expand ${expected} directly in the entry file so readers see the full definition without jumping through a factory.`,
      );
    }
  }

  if (input.kind === "experiment") {
    return diagnostics.toSorted(compareDiagnostics);
  }

  const walkBlock = (statements: readonly SyntaxNode[], ctx: WalkContext): void => {
    const localArrays = new Set(ctx.staticArrays);
    for (const stmt of statements) {
      if (stmt.type === "VariableDeclaration" && stmt.kind === "const") {
        for (const item of nodesOf(stmt.declarations)) {
          const name = identifierName(item.id);
          if (name === undefined) continue;
          if (isStaticTableArray(item.init)) localArrays.add(name);
          else localArrays.delete(name);
        }
      }
    }
    const nextCtx: WalkContext = { ...ctx, staticArrays: localArrays };
    for (const stmt of statements) walk(stmt, nextCtx);
  };

  const walk = (node: SyntaxNode, ctx: WalkContext): void => {
    // Track entering defineEval / defineScoreEval test(t)
    if (node.type === "CallExpression") {
      const name = calleeName(node);
      if (name !== undefined && EVAL_DEFINITION_CALLEES.has(name)) {
        const isScore = SCORE_DEFINITION_CALLEES.has(name);
        const args = callArguments(node);
        const configArg = unwrap(args[0]);
        if (configArg?.type === "ObjectExpression") {
          for (const prop of nodesOf(configArg.properties)) {
            if (isEvalTestProperty(prop) && syntaxNode(prop.value)) {
              walk(prop.value, { ...ctx, inScoreEval: isScore, inTestFn: true });
            } else {
              walk(prop, ctx);
            }
          }
          for (let i = 1; i < args.length; i++) walk(args[i]!, ctx);
          return;
        }
      }
    }

    if (node.type === "BlockStatement") {
      walkBlock(nodesOf(node.body), ctx);
      return;
    }

    // Statement-level assertion checks
    if (node.type === "ExpressionStatement") {
      const rawExpr = unwrap(node.expression);
      const isAwaited = rawExpr?.type === "AwaitExpression";
      const expr = isAwaited ? unwrap(rawExpr.argument) : rawExpr;
      if (expr?.type === "CallExpression") {
        const chain = fluentMethodChain(expr);
        if (chain.length > 0) {
          const hasRequire = chain.some((link) => link.method === "require");
          const hasOrStop = chain.some((link) => link.method === "orStop");
          const hasGate = chain.some((link) => link.method === "gate");
          const hasScore = chain.some((link) => link.method === "score");

          if (!isAwaited && (hasRequire || hasOrStop)) {
            const controlMethod = hasRequire ? ".require()" : ".orStop()";
            emit(
              "assertion/unawaited-control",
              expr.start,
              `${controlMethod} is not awaited.`,
              `Add await before this call so a failing prerequisite stops execution immediately.`,
            );
          }

          if (ctx.inScoreEval && ctx.inTestFn) {
            const root = chain[0]!;
            if (hasOrStop && !hasGate && !hasRequire && ASSERTION_ROOT_METHODS.has(root.method)) {
              emit(
                "assertion/score-eval-ungated-or-stop",
                expr.start,
                `.orStop() in defineScoreEval stops execution without gating the verdict.`,
                `Use await handle.require() or chain .gate().orStop() so prerequisite failure fails the verdict instead of producing a 0-score scored Attempt.`,
              );
            } else if (ASSERTION_ROOT_METHODS.has(root.method) && !hasScore && !hasGate && !hasRequire && !hasOrStop) {
              emit(
                "assertion/score-eval-dangling-check",
                expr.start,
                `Assertion .${root.method}() in defineScoreEval has no .score(), .gate(), or .require().`,
                `Attach .score(points), .gate(), or await ...require() so this assertion explicitly contributes to scoring or verdict gating.`,
              );
            }
          }
        }
      }
    }

    // Rule: assertion/missing-data-zero-fallback
    if (
      node.type === "LogicalExpression" &&
      (node.operator === "??" || node.operator === "||") &&
      isZeroLiteral(node.right) &&
      isUsageExpression(node.left)
    ) {
      emit(
        "assertion/missing-data-zero-fallback",
        node.start,
        `Missing usage or cost data is defaulted to 0 via ${String(node.operator)} 0.`,
        `Pass the usage metric directly to t.check() / t.maxTokens() / t.maxCost() so missing data stays unavailable instead of reading as zero.`,
      );
    }

    // Rule: taste/manual-waiting-loop (while/if status === "waiting")
    if (ctx.inTestFn && (node.type === "WhileStatement" || node.type === "IfStatement") && syntaxNode(node.test)) {
      if (isWaitingComparison(node.test)) {
        emit(
          "taste/manual-waiting-loop",
          node.start,
          `Manual status === "waiting" branching handles agent follow-up questions in test code.`,
          `Provide user facts via t.send(prompt, { user }) or t.user(...) so NiceEval drives follow-up answers automatically.`,
        );
      }
    }

    // Rule: taste/loop-registered-assertions (for..of over static table)
    if (ctx.inTestFn && node.type === "ForOfStatement" && syntaxNode(node.body)) {
      const right = unwrap(node.right);
      const isStaticRight =
        isStaticTableArray(right) ||
        (right?.type === "Identifier" && typeof right.name === "string" && ctx.staticArrays.has(right.name));
      if (isStaticRight && containsLoopAssertion(node.body)) {
        emit(
          "taste/loop-registered-assertions",
          node.start,
          `Assertions are registered in a loop over a static array table.`,
          `Write each assertion inline in test(t) with its prompt, score, and label in one place.`,
        );
      }
    }

    // Rule: taste/manual-wall-clock-timing (Date.now() subtraction or timing variable)
    if (ctx.inTestFn && node.type === "BinaryExpression" && node.operator === "-") {
      const left = unwrap(node.left);
      const right = unwrap(node.right);
      if ((left !== undefined && isDateNowCall(left)) || (right !== undefined && isDateNowCall(right))) {
        emit(
          "taste/manual-wall-clock-timing",
          node.start,
          `Manual wall-clock timing computed with Date.now().`,
          `Use t.elapsedMs with atMost(...) for run duration, or read business time from the application adapter.`,
        );
      }
    }
    if (ctx.inTestFn && node.type === "VariableDeclarator") {
      const name = identifierName(node.id);
      const init = unwrap(node.init);
      if (name !== undefined && TIMING_VARIABLE_PATTERN.test(name) && init !== undefined && isDateNowCall(init)) {
        emit(
          "taste/manual-wall-clock-timing",
          node.start,
          `Manual wall-clock timestamp captured with Date.now() in "${name}".`,
          `Use t.elapsedMs with atMost(...) for run duration, or read business time from the application adapter.`,
        );
      }
    }

    // Call-level rules
    if (node.type === "CallExpression") {
      if (ctx.inTestFn && isPerformanceNowCall(node)) {
        emit(
          "taste/manual-wall-clock-timing",
          node.start,
          `Manual wall-clock timing with performance.now() inside test(t).`,
          `Use t.elapsedMs with atMost(...) for run duration, or read business time from the application adapter.`,
        );
      }

      const callee = unwrap(node.callee);
      if (callee?.type === "MemberExpression") {
        const method = memberProperty(callee);
        const args = callArguments(node);

        // Rule: assertion/constant-check & taste/manual-collection-count
        if (method === "check" && args.length >= 1) {
          if (isBooleanLiteral(args[0])) {
            const literal = unwrap(args[0])?.value;
            emit(
              "assertion/constant-check",
              node.start,
              `.check(${String(literal)}, ...) asserts a constant boolean literal instead of an observed fact.`,
              `Pass the real observed value or predicate result to .check(value, matcher) so failures retain evidence.`,
            );
          } else if (isFilterDotLength(args[0])) {
            emit(
              "taste/manual-collection-count",
              node.start,
              `Avoid computing .filter(...).length inside .check().`,
              `Use countWhere(...) or filterWhere(...) from niceeval/expect so incomplete collections preserve unavailable diagnostics.`,
            );
          }
        }

        // Rule: taste/redundant-succeeded-label
        if (method === "label" && args.length >= 1 && !reportedChains.has(node)) {
          const chain = fluentMethodChain(node);
          const hasSucceeded = chain.some((link) => link.method === "succeeded");
          const labelText = staticString(args[0])?.trim();
          if (hasSucceeded && labelText !== undefined && REDUNDANT_SUCCEEDED_LABEL.test(labelText)) {
            reportedChains.add(node);
            emit(
              "taste/redundant-succeeded-label",
              node.start,
              `Redundant label ${JSON.stringify(labelText)} merely restates .succeeded().`,
              `Omit .label() on self-evident .succeeded() checks, or describe the specific business milestone.`,
            );
          }
        }

        // Rule: taste/manual-waiting-loop (.respond(...))
        if (ctx.inTestFn && method === "respond") {
          emit(
            "taste/manual-waiting-loop",
            node.start,
            `Direct .respond() call hardcodes follow-up dialog orchestration inside test(t).`,
            `Provide user facts via t.send(prompt, { user }) or t.user(...) so NiceEval answers agent questions automatically.`,
          );
        }

        // Rule: taste/judge-protocol-in-rubric
        if (method === "judge" && args.length >= 1) {
          const rubric = (args.length >= 2 ? staticString(args[1]) : undefined) ?? staticString(args[0]);
          if (rubric !== undefined && JUDGE_PROTOCOL_PATTERN.test(rubric)) {
            emit(
              "taste/judge-protocol-in-rubric",
              node.start,
              `Binary .judge() rubric embeds explicit Y/N or YES/NO protocol instructions.`,
              `Write the binary criterion as a plain statement; NiceEval manages the judge verdict protocol.`,
            );
          }
        }

        // Rule: taste/loop-registered-assertions (.forEach over static table)
        if (ctx.inTestFn && method === "forEach" && args.length >= 1) {
          const target = unwrap(callee.object);
          const callback = unwrap(args[0]);
          const isStaticTarget =
            isStaticTableArray(target) ||
            (target?.type === "Identifier" && typeof target.name === "string" && ctx.staticArrays.has(target.name));
          if (
            isStaticTarget &&
            (callback?.type === "ArrowFunctionExpression" || callback?.type === "FunctionExpression") &&
            syntaxNode(callback.body) &&
            containsLoopAssertion(callback.body)
          ) {
            emit(
              "taste/loop-registered-assertions",
              node.start,
              `Assertions are registered in .forEach() over a static array table.`,
              `Write each assertion inline in test(t) with its prompt, score, and label in one place.`,
            );
          }
        }

        // Rule: taste/manual-git-diff-check
        if (ctx.inTestFn && isSandboxExecCall(node) && args.length >= 1) {
          const command = staticStringHead(args[0]);
          if (command !== undefined && GIT_DIFF_COMMAND_PATTERN.test(command)) {
            emit(
              "taste/manual-git-diff-check",
              node.start,
              `Running "${command.trim().split(/\r?\n/u)[0]}" inside test(t) manually inspects workspace changes.`,
              `Use native t.sandbox.noChanges(), changedOnlyWithin(), unchangedWithin(), or fileChanged() assertions instead.`,
            );
          }
        }
      }
    }

    for (const child of childNodes(node)) walk(child, ctx);
  };

  walkBlock(topLevelStatements, {
    inScoreEval: false,
    inTestFn: false,
    staticArrays: topLevelStaticArrays,
  });

  return diagnostics.toSorted(compareDiagnostics);
}
