// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import {
  childNodes,
  SourceParseError,
  sourcePosition,
  syntaxNode,
  walkSyntax,
  type SyntaxNode,
} from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  collectTopLevelConsts,
  defaultExportNode,
  fluentMethodChain,
  hasDefaultExport,
  identifierName,
  memberProperty,
  nodesOf,
  objectProperty,
  parseLintSource,
  propertyKeyName,
  staticNumber,
  staticOrTemplateText,
  staticString,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";
import { compareDiagnostics, ruleMeta, type LintDiagnostic, type LintRuleId } from "./catalog.ts";
import { isSuppressed, parseSuppressions, type SuppressionIndex } from "./suppressions.ts";

export type LintFileKind = "eval" | "eval-group" | "experiment" | "config" | "helper";

export interface PreParsedSource {
  readonly program: SyntaxNode;
  readonly suppressions: SuppressionIndex;
}

export interface LintSourceInput {
  readonly file: string;
  readonly kind: LintFileKind;
  readonly source: string;
  readonly enabledRules: ReadonlySet<LintRuleId>;
  readonly parsed?: PreParsedSource | undefined;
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
const SANDBOX_EXEC_METHODS = new Set(["runShell", "runShellOrThrow", "runCommand", "runCommandOrThrow", "exec"]);
const SANDBOX_UNCHECKED_METHODS = new Set(["runShell", "runCommand"]);
const JUDGE_MATERIAL_METHODS = new Set(["judge", "grade", "closeQA"]);
const HIDDEN_HELPER_METHODS = new Set(["score", "gate", "judge", "grade", "closeQA"]);
const BOOLEAN_COLLAPSE_CALL_METHODS = new Set(["some", "every", "includes", "startsWith", "endsWith", "test"]);
const COMPARISON_OPERATORS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">=", "in", "instanceof"]);

const USAGE_IDENTIFIER_PATTERN =
  /^(?:totalTokens|inputTokens|outputTokens|reasoningTokens|cached|cachedTokens|cachedInputTokens|cacheReadTokens|cacheWriteTokens|cacheCreationTokens|promptTokens|completionTokens|tokens|cost|costUsd|totalCost|totalCostUsd|prompt_tokens|completion_tokens|total_tokens|input_tokens|output_tokens|cached_tokens|reasoning_tokens)$/iu;

const EVIDENCE_COLLECTION_PATTERN =
  /^(?:toolCalls|tools|events|actions|messages|spans|logs|speeches|trajectory|calls|turns|records)$/iu;

const JUDGE_FILTERED_COLLECTION_PATTERN = /^(?:speeches|messages|dialogue|journal|events|logs)$/iu;

const SECRET_ENV_NAME_PATTERN = /(?:KEY|SECRET|TOKEN|PASSWORD)/iu;

const PRIVATE_STORE_PATH_PATTERN = /(?:^|[/\\])\.niceeval(?:$|[/\\])/u;

const REDUNDANT_SUCCEEDED_LABEL =
  /^(?:turn\s*\d*\s*)?(?:succeeded|success|passed|ok|completed|成功|通过|执行成功|正常完成|顺利完成)$/iu;

const JUDGE_YN_PROTOCOL_PATTERN =
  /(?:Y\s*当且仅当|否则判\s*N|判\s*N(?:\b|[\s，。；,.])|回复\s*[YN](?:\b|[\s，。；,.])|输出\s*[YN](?:\b|[\s，。；,.])|\banswer\s+(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b|\breply\s+(?:with\s+)?(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b|\brespond\s+(?:with\s+)?(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b|\boutput\s+(?:YES\s*(?:or|\/)\s*NO|Y\s*\/\s*N)\b)/iu;

const JUDGE_PROSE_SCALE_PATTERN =
  /(?:(?:score|rate|grade)\s+(?:from|between)\s+0(?:\.0)?\s+(?:to|and|-|~)\s+1(?:\.0)?\b|\b0(?:\.0)?\s*[-~～]\s*1(?:\.0)?\s*(?:scale|score|points?|分)|\b0(?:\.0)?\s*=\s*[^,\n]{2,}.*\b1(?:\.0)?\s*=\s*|评分范围\s*[:：]?\s*0(?:\.0)?\s*(?:[-~～到至])\s*1(?:\.0)?|(?:给|打|返回|输出)\s*0(?:\.0)?\s*(?:[-~～到至])\s*1(?:\.0)?\s*分)/iu;

const TIMING_VARIABLE_PATTERN = /(?:start|started|begin|elapsed|duration|time|ms|t0|t1|end|ended)/iu;

const GIT_DIFF_COMMAND_PATTERN = /(?:^|&&|\|\||;|\n)\s*(?:cd\s+[^&;\n]+\s*&&\s*)?git\s+(?:status|diff)\b/u;

const SETUP_SHELL_PATTERN =
  /(?:^|&&|\|\||;|\n)\s*(?:sudo\s+)?(?:git\s+clone\b|(?:npm|yarn|pnpm)\s+(?:install|ci|add)\b|apt-get\s+(?:update|install)\b|apt\s+install\b|(?:uv\s+)?pip3?\s+install\b)/u;

function isZeroLiteral(raw: unknown): boolean {
  const node = unwrap(raw);
  return node?.type === "Literal" && node.value === 0;
}

function isNonZeroNumberLiteral(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Identifier" && node.name === "Infinity") return true;
  if (node.type === "UnaryExpression" && node.operator === "-") {
    const arg = unwrap(node.argument);
    if (arg?.type === "Identifier" && arg.name === "Infinity") return true;
    return arg?.type === "Literal" && typeof arg.value === "number" && arg.value !== 0;
  }
  return node.type === "Literal" && typeof node.value === "number" && node.value !== 0;
}

function isBooleanLiteral(raw: unknown): boolean {
  const node = unwrap(raw);
  return node?.type === "Literal" && typeof node.value === "boolean";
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

function isFilterCall(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined || node.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  return callee !== undefined && callee.type === "MemberExpression" && uncomputedMemberProperty(callee) === "filter";
}

function isFilterDotLength(
  raw: unknown,
  filterVars?: ReadonlySet<string>,
  filterLengthVars?: ReadonlySet<string>,
): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Identifier" && typeof node.name === "string" && filterLengthVars?.has(node.name) === true) {
    return true;
  }
  if (node.type !== "MemberExpression" || uncomputedMemberProperty(node) !== "length") return false;
  const target = unwrap(node.object);
  if (target === undefined) return false;
  if (isFilterCall(target)) return true;
  return target.type === "Identifier" && typeof target.name === "string" && filterVars?.has(target.name) === true;
}

function isWaitingComparison(node: SyntaxNode): boolean {
  let found = false;
  const scan = (current: SyntaxNode): void => {
    if (found) return;
    if (current.type === "BinaryExpression" && (current.operator === "===" || current.operator === "==")) {
      const left = unwrap(current.left);
      const right = unwrap(current.right);
      const leftIsStatus = left?.type === "MemberExpression" && uncomputedMemberProperty(left) === "status";
      const rightIsStatus = right?.type === "MemberExpression" && uncomputedMemberProperty(right) === "status";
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

function referencesStaticArray(node: SyntaxNode, staticArrays: ReadonlySet<string>): boolean {
  let found = false;
  walkSyntax(node, (current) => {
    if (found) return;
    if (current.type === "Identifier" && typeof current.name === "string" && staticArrays.has(current.name)) {
      found = true;
    }
  });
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

function isSandboxReceiver(raw: unknown): boolean {
  const receiver = unwrap(raw);
  if (receiver === undefined) return false;
  if (receiver.type === "Identifier" && receiver.name === "sandbox") return true;
  return receiver.type === "MemberExpression" && uncomputedMemberProperty(receiver) === "sandbox";
}

function isSandboxExecCall(callNode: SyntaxNode): { readonly method: string } | undefined {
  const callee = unwrap(callNode.callee);
  if (callee === undefined || callee.type !== "MemberExpression") return undefined;
  const method = uncomputedMemberProperty(callee);
  if (method === undefined || !SANDBOX_EXEC_METHODS.has(method)) return undefined;
  return isSandboxReceiver(callee.object) ? { method } : undefined;
}

function extractGitDiffCommand(method: string, args: readonly SyntaxNode[]): string | undefined {
  if (args.length === 0) return undefined;
  if (method === "runCommand" || method === "runCommandOrThrow") {
    const cmd = staticString(args[0]);
    if (cmd !== "git") return undefined;
    const argvNode = unwrap(args[1]);
    if (argvNode?.type !== "ArrayExpression") return undefined;
    const argv = nodesOf(argvNode.elements)
      .map((el) => staticString(el))
      .filter((item): item is string => item !== undefined);
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i]!;
      if (token === "status" || token === "diff") {
        return `git ${argv.join(" ")}`;
      }
      // Skip git global options that take a value (e.g. -C <dir>, --git-dir <dir>)
      if (token === "-C" || token === "--git-dir" || token === "--work-tree") {
        i++;
        continue;
      }
      if (token.startsWith("-")) continue;
      break;
    }
    return undefined;
  }
  const script = staticOrTemplateText(args[0]);
  if (script !== undefined && GIT_DIFF_COMMAND_PATTERN.test(script)) {
    return script.trim().split(/\r?\n/u)[0] ?? "git status/diff";
  }
  return undefined;
}

function extractSetupInTestCommand(method: string, args: readonly SyntaxNode[]): string | undefined {
  if (args.length === 0) return undefined;
  if (method === "runCommand" || method === "runCommandOrThrow") {
    const cmd = staticString(args[0]);
    if (cmd === undefined) return undefined;
    const argvNode = unwrap(args[1]);
    const argv =
      argvNode?.type === "ArrayExpression"
        ? nodesOf(argvNode.elements)
            .map((el) => staticString(el))
            .filter((item): item is string => item !== undefined)
        : [];
    const joined = `${cmd} ${argv.join(" ")}`.trim();
    if (SETUP_SHELL_PATTERN.test(joined)) return joined;
    return undefined;
  }
  const script = staticOrTemplateText(args[0]);
  if (script !== undefined && SETUP_SHELL_PATTERN.test(script)) {
    return script.trim().split(/\r?\n/u)[0] ?? script;
  }
  return undefined;
}

function isDateNowCall(node: SyntaxNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  return (
    callee !== undefined &&
    callee.type === "MemberExpression" &&
    identifierName(callee.object) === "Date" &&
    uncomputedMemberProperty(callee) === "now"
  );
}

function isPerformanceNowCall(node: SyntaxNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  return (
    callee !== undefined &&
    callee.type === "MemberExpression" &&
    identifierName(callee.object) === "performance" &&
    uncomputedMemberProperty(callee) === "now"
  );
}

function isEvalTestProperty(prop: SyntaxNode): boolean {
  if (prop.type !== "Property" || prop.computed === true) return false;
  const key = prop.key;
  if (!syntaxNode(key)) return false;
  if (key.type === "Identifier" && key.name === "test") return true;
  return key.type === "Literal" && key.value === "test";
}

function extractTestParamNames(testFn: SyntaxNode): {
  readonly contextParam: string | undefined;
  readonly rowParam: string | undefined;
} {
  if (testFn.type !== "FunctionExpression" && testFn.type !== "ArrowFunctionExpression") {
    return { contextParam: undefined, rowParam: undefined };
  }
  const params = nodesOf(testFn.params);
  return {
    contextParam: identifierName(params[0]),
    rowParam: identifierName(params[1]),
  };
}

function isObjectFromEntriesMap(raw: unknown, topLevelConsts: ReadonlyMap<string, SyntaxNode>): boolean {
  const node = unwrap(raw);
  if (node?.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  if (
    callee?.type !== "MemberExpression" ||
    identifierName(callee.object) !== "Object" ||
    uncomputedMemberProperty(callee) !== "fromEntries"
  ) {
    return false;
  }
  const arg0 = unwrap(callArguments(node)[0]);
  const resolvedArg0 =
    arg0?.type === "Identifier" && typeof arg0.name === "string" ? (topLevelConsts.get(arg0.name) ?? arg0) : arg0;
  if (resolvedArg0?.type !== "CallExpression") return false;
  const innerCallee = unwrap(resolvedArg0.callee);
  return innerCallee?.type === "MemberExpression" && uncomputedMemberProperty(innerCallee) === "map";
}

function isHitlRespondPayload(raw: unknown, localConsts: ReadonlyMap<string, SyntaxNode>): boolean {
  let node = unwrap(raw);
  if (node?.type === "Identifier" && typeof node.name === "string") {
    const resolved = localConsts.get(node.name);
    if (resolved !== undefined) node = resolved;
  }
  if (node?.type !== "ObjectExpression") return false;
  for (const prop of nodesOf(node.properties)) {
    const key = propertyKeyName(prop);
    if (key === "request" || key === "optionId") return true;
  }
  return false;
}

function isSecretProcessEnvAccess(raw: unknown): string | undefined {
  const node = unwrap(raw);
  if (node?.type !== "MemberExpression") return undefined;
  const obj = unwrap(node.object);
  if (obj?.type !== "MemberExpression") return undefined;
  if (identifierName(obj.object) !== "process" || uncomputedMemberProperty(obj) !== "env") return undefined;
  const envName = memberProperty(node);
  if (envName !== undefined && SECRET_ENV_NAME_PATTERN.test(envName)) {
    return envName;
  }
  return undefined;
}

function findSecretEnvInExpr(raw: unknown, secretVars: ReadonlySet<string>): string | undefined {
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  let found: string | undefined;
  const scan = (current: SyntaxNode): void => {
    if (found !== undefined) return;
    const direct = isSecretProcessEnvAccess(current);
    if (direct !== undefined) {
      found = `process.env.${direct}`;
      return;
    }
    if (current.type === "Identifier" && typeof current.name === "string" && secretVars.has(current.name)) {
      found = current.name;
      return;
    }
    for (const child of childNodes(current)) scan(child);
  };
  scan(node);
  return found;
}

function containsDirectIsDefined(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node?.type !== "CallExpression") return false;
  const name = calleeName(node);
  if (name === "isDefined") return true;
  if (name === "and" || name === "or" || name === "not") {
    return callArguments(node).some((arg) => containsDirectIsDefined(arg));
  }
  return false;
}

function containsOptionalChain(raw: unknown): boolean {
  const node = unwrap(raw, false);
  if (node === undefined) return false;
  if (node.type === "ChainExpression") return true;
  if ((node.type === "MemberExpression" || node.type === "CallExpression") && node.optional === true) {
    return true;
  }
  return false;
}

function containsOptionalChainDeep(raw: unknown): boolean {
  const node = unwrap(raw, false);
  if (node === undefined) return false;
  let found = false;
  walkSyntax(node, (current) => {
    if (found) return;
    if (
      current.type === "ChainExpression" ||
      ((current.type === "MemberExpression" || current.type === "CallExpression") && current.optional === true)
    ) {
      found = true;
    }
  });
  return found;
}

function isBooleanMatcher(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node?.type !== "CallExpression") return false;
  const name = calleeName(node);
  if (name === "isTrue" || name === "isFalse") return true;
  if (name === "equals") {
    const args = callArguments(node);
    return args.length >= 1 && isBooleanLiteral(args[0]);
  }
  return false;
}

function isCollapsedBooleanExpr(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (
    node.type === "BinaryExpression" &&
    typeof node.operator === "string" &&
    COMPARISON_OPERATORS.has(node.operator)
  ) {
    return true;
  }
  if (node.type === "LogicalExpression" && (node.operator === "&&" || node.operator === "||")) {
    return true;
  }
  if (node.type === "UnaryExpression" && node.operator === "!") {
    return true;
  }
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (callee?.type === "Identifier" && callee.name === "Boolean") return true;
    if (callee?.type === "MemberExpression") {
      const method = uncomputedMemberProperty(callee);
      if (method !== undefined && BOOLEAN_COLLAPSE_CALL_METHODS.has(method)) return true;
    }
  }
  return false;
}

function isZeroOneTernary(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node?.type !== "ConditionalExpression") return false;
  const cons = staticNumber(node.consequent);
  const alt = staticNumber(node.alternate);
  return (cons === 1 && alt === 0) || (cons === 0 && alt === 1);
}

function hasObjectPropertyDeep(obj: SyntaxNode, keyName: string): boolean {
  if (obj.type !== "ObjectExpression") return false;
  for (const prop of nodesOf(obj.properties)) {
    if (propertyKeyName(prop) === keyName) return true;
    if (prop.type === "SpreadElement" && syntaxNode(prop.argument)) {
      let found = false;
      walkSyntax(prop.argument, (inner) => {
        if (found) return;
        if (inner.type === "ObjectExpression" && objectProperty(inner, keyName) !== undefined) {
          found = true;
        }
      });
      if (found) return true;
    }
  }
  return false;
}

function isLocalhostUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".localhost") ||
      host.endsWith(".invalid") ||
      host.endsWith(".example")
    );
  } catch {
    return false;
  }
}

function isEmptyStringReturnCallback(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "ArrowFunctionExpression") {
    if (staticString(node.body) === "") return true;
    if (syntaxNode(node.body) && node.body.type === "BlockStatement") {
      const stmts = nodesOf(node.body.body);
      if (stmts.length === 1 && stmts[0]?.type === "ReturnStatement") {
        return staticString(stmts[0].argument) === "";
      }
    }
  }
  if (node.type === "FunctionExpression" && syntaxNode(node.body) && node.body.type === "BlockStatement") {
    const stmts = nodesOf(node.body.body);
    if (stmts.length === 1 && stmts[0]?.type === "ReturnStatement") {
      return staticString(stmts[0].argument) === "";
    }
  }
  return false;
}

function hasEvidenceCollectionIdentifier(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  let found = false;
  walkSyntax(node, (current) => {
    if (found) return;
    if (
      current.type === "Identifier" &&
      typeof current.name === "string" &&
      EVIDENCE_COLLECTION_PATTERN.test(current.name)
    ) {
      found = true;
    } else if (current.type === "MemberExpression") {
      const prop = uncomputedMemberProperty(current);
      if (prop !== undefined && EVIDENCE_COLLECTION_PATTERN.test(prop)) found = true;
    }
  });
  return found;
}

function containsNonComputedOptionalChain(raw: unknown): boolean {
  const node = unwrap(raw, false);
  if (node === undefined) return false;
  let found = false;
  walkSyntax(node, (current) => {
    if (found) return;
    if (current.type === "MemberExpression" && current.optional === true && current.computed !== true) {
      found = true;
    } else if (current.type === "CallExpression" && current.optional === true) {
      found = true;
    }
  });
  return found;
}

function isOptionalZeroFallback(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node?.type !== "LogicalExpression") return false;
  if (node.operator !== "??" && node.operator !== "||") return false;
  if (!isZeroLiteral(node.right)) return false;
  return containsNonComputedOptionalChain(node.left);
}

function isOptionalCollectionFallback(raw: unknown, inTestFn: boolean): boolean {
  const node = unwrap(raw);
  if (node?.type !== "LogicalExpression") return false;
  if (node.operator !== "??" && node.operator !== "||") return false;
  if (!isBooleanLiteral(node.right)) return false;
  if (!containsOptionalChainDeep(node.left)) return false;
  const left = unwrap(node.left);
  if (left?.type !== "CallExpression") return false;
  const callee = unwrap(left.callee);
  if (callee?.type !== "MemberExpression") return false;
  const method = uncomputedMemberProperty(callee);
  if (method !== "some" && method !== "every" && method !== "includes") return false;
  return inTestFn || hasEvidenceCollectionIdentifier(callee.object);
}

function isReadTextEmptyCatch(node: SyntaxNode): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  if (callee?.type !== "MemberExpression" || uncomputedMemberProperty(callee) !== "catch") return false;
  const args = callArguments(node);
  if (args.length < 1 || !isEmptyStringReturnCallback(args[0])) return false;
  const receiver = unwrap(callee.object);
  if (receiver?.type !== "CallExpression") return false;
  return calleeName(receiver) === "readText";
}

function isJudgeMaterialTarget(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Identifier" && typeof node.name === "string") {
    return JUDGE_FILTERED_COLLECTION_PATTERN.test(node.name);
  }
  if (node.type === "MemberExpression") {
    const prop = uncomputedMemberProperty(node);
    return prop !== undefined && JUDGE_FILTERED_COLLECTION_PATTERN.test(prop);
  }
  return false;
}

function findTruncatedOrFilteredMaterial(
  raw: unknown,
  slicedVars: ReadonlySet<string>,
): { readonly kind: "slice" | "filter"; readonly offset: number } | undefined {
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  let found: { readonly kind: "slice" | "filter"; readonly offset: number } | undefined;
  const scan = (current: SyntaxNode): void => {
    if (found !== undefined) return;
    if (
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      return;
    }
    if (current.type === "Identifier" && typeof current.name === "string" && slicedVars.has(current.name)) {
      found = { kind: "slice", offset: current.start };
      return;
    }
    if (current.type === "CallExpression") {
      const callee = unwrap(current.callee);
      if (callee?.type === "MemberExpression") {
        const method = uncomputedMemberProperty(callee);
        if (method === "slice") {
          found = { kind: "slice", offset: current.start };
          return;
        }
        if (method === "filter" && isJudgeMaterialTarget(callee.object)) {
          found = { kind: "filter", offset: current.start };
          return;
        }
      }
    }
    for (const child of childNodes(current)) scan(child);
  };
  scan(node);
  return found;
}

function extractJudgeRubricAndMaterial(
  method: string,
  args: readonly SyntaxNode[],
): {
  readonly material: SyntaxNode | undefined;
  readonly rubric: SyntaxNode | undefined;
  readonly options: SyntaxNode | undefined;
} {
  if (args.length === 0) return { material: undefined, rubric: undefined, options: undefined };
  if (method === "closeQA") {
    return {
      material: args.length >= 2 ? args[0] : undefined,
      rubric: args.length >= 2 ? args[1] : args[0],
      options: args.length >= 3 ? args[2] : undefined,
    };
  }
  if (args.length === 1) {
    return { material: undefined, rubric: args[0], options: undefined };
  }
  const second = unwrap(args[1]);
  // 2-arg form on Turn/Review: turn.judge(rubric, options) or turn.grade(rubric, options)
  if (args.length === 2 && second?.type === "ObjectExpression") {
    return { material: undefined, rubric: args[0], options: second };
  }
  // 2-or-3-arg form on Context: t.judge(material, rubric, options?) / t.grade(material, rubric, options?)
  return {
    material: args[0],
    rubric: args[1],
    options: args.length >= 3 ? unwrap(args[2]) : undefined,
  };
}

function hasSendCallInNode(root: SyntaxNode): boolean {
  let found = false;
  walkSyntax(root, (node) => {
    if (found || node.type !== "CallExpression") return;
    const callee = unwrap(node.callee);
    if (callee?.type === "MemberExpression" && uncomputedMemberProperty(callee) === "send") {
      found = true;
    }
  });
  return found;
}

function collectAgentJudgeHandles(
  testFn: SyntaxNode,
  contextParam: string | undefined,
  localJudgeAgentNames: ReadonlySet<string>,
): ReadonlySet<string> {
  const handles = new Set<string>();
  const candidateHandles = new Set<string>();
  const calledJudgeOrGrade = new Set<string>();

  walkSyntax(testFn, (node) => {
    if (node.type === "VariableDeclarator") {
      const name = identifierName(node.id);
      const init = unwrap(node.init);
      if (name === undefined || init?.type !== "CallExpression") return;
      const calleeId = identifierName(init.callee);
      if (calleeId !== undefined && localJudgeAgentNames.has(calleeId)) {
        handles.add(name);
        return;
      }
      const args = callArguments(init);
      const firstArgId = identifierName(args[0]);
      if (
        calleeId !== undefined &&
        firstArgId !== undefined &&
        (firstArgId === contextParam || firstArgId === "t" || firstArgId === "turn" || firstArgId === "session")
      ) {
        if (/reviewer|judge/iu.test(calleeId)) {
          handles.add(name);
        } else {
          candidateHandles.add(name);
        }
      }
    }
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      if (callee?.type === "MemberExpression") {
        const method = uncomputedMemberProperty(callee);
        const objId = identifierName(callee.object);
        if (objId !== undefined && (method === "judge" || method === "grade")) {
          calledJudgeOrGrade.add(objId);
        }
      }
    }
  });

  for (const name of candidateHandles) {
    if (calledJudgeOrGrade.has(name)) handles.add(name);
  }
  return handles;
}

interface BranchAssertionSummary {
  readonly hasScoredOrGated: boolean;
  readonly hasAnyAssertion: boolean;
  readonly staticLabels: readonly string[];
  readonly terminatesAttempt: boolean;
}

function summarizeBranchAssertions(node: SyntaxNode, contextParam: string | undefined): BranchAssertionSummary {
  let hasScoredOrGated = false;
  let hasAnyAssertion = false;
  const staticLabels: string[] = [];
  let terminatesAttempt = false;

  const checkTerminator = (stmts: readonly SyntaxNode[]): boolean => {
    const last = stmts.at(-1);
    if (last === undefined) return false;
    if (last.type === "ThrowStatement" || last.type === "ReturnStatement") return true;
    if (last.type === "ExpressionStatement") {
      const expr = unwrap(last.expression);
      const call = expr?.type === "AwaitExpression" ? unwrap(expr.argument) : expr;
      if (call?.type === "CallExpression") {
        const callee = unwrap(call.callee);
        if (callee?.type === "MemberExpression" && uncomputedMemberProperty(callee) === "skip") {
          return true;
        }
      }
    }
    return false;
  };

  if (node.type === "BlockStatement") {
    terminatesAttempt = checkTerminator(nodesOf(node.body));
  } else {
    terminatesAttempt = checkTerminator([node]);
  }

  const scan = (current: SyntaxNode): void => {
    if (
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      return;
    }
    if (current.type === "CallExpression") {
      // Descend into t.group("...", () => { ... })
      const callee = unwrap(current.callee);
      if (callee?.type === "MemberExpression" && uncomputedMemberProperty(callee) === "group") {
        const cb = callArguments(current).find(
          (arg) => arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression",
        );
        if (cb !== undefined && syntaxNode(cb.body)) {
          scan(cb.body);
        }
        return;
      }

      const chain = fluentMethodChain(current);
      const root = chain[0];
      if (root !== undefined) {
        const isRootAssertion =
          ASSERTION_ROOT_METHODS.has(root.method) ||
          (root.method === "score" &&
            (identifierName(root.receiver) === contextParam || identifierName(root.receiver) === "t")) ||
          (identifierName(root.receiver) === contextParam &&
            chain.some((link) => link.method === "score" || link.method === "gate"));

        if (isRootAssertion) {
          hasAnyAssertion = true;
          if (chain.some((link) => link.method === "score" || link.method === "gate")) {
            hasScoredOrGated = true;
          }
          for (const link of chain) {
            if (link.method === "label") {
              const text = staticString(callArguments(link.call)[0]);
              if (text !== undefined) staticLabels.push(text);
            }
          }
          return;
        }
      }
    }
    for (const child of childNodes(current)) scan(child);
  };

  scan(node);
  return {
    hasScoredOrGated,
    hasAnyAssertion,
    staticLabels: [...new Set(staticLabels)].toSorted(),
    terminatesAttempt,
  };
}

function collectConditionalAssignedVars(testFn: SyntaxNode): ReadonlySet<string> {
  const dynamicVars = new Set<string>();
  const scan = (node: SyntaxNode, inConditional: boolean): void => {
    if (node.type === "VariableDeclarator") {
      const name = identifierName(node.id);
      const init = unwrap(node.init);
      if (name !== undefined && init?.type === "ConditionalExpression") {
        dynamicVars.add(name);
      }
    }
    if (inConditional && node.type === "AssignmentExpression") {
      const leftName = identifierName(node.left);
      if (leftName !== undefined) dynamicVars.add(leftName);
    }
    const nextCond =
      inConditional ||
      node.type === "IfStatement" ||
      node.type === "SwitchStatement" ||
      node.type === "ConditionalExpression";
    for (const child of childNodes(node)) scan(child, nextCond);
  };
  scan(testFn, false);
  return dynamicVars;
}

function collectDynamicLabelVars(
  testFn: SyntaxNode,
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
  rowParam: string | undefined,
): ReadonlySet<string> {
  const dynamicVars = new Set<string>();
  walkSyntax(testFn, (node) => {
    if (node.type !== "VariableDeclarator") return;
    const name = identifierName(node.id);
    if (name === undefined) return;
    if (isDynamicLabelExpr(node.init, topLevelConsts, rowParam, new Set())) {
      dynamicVars.add(name);
    }
  });
  return dynamicVars;
}

function isStaticConstExpression(
  raw: unknown,
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
  rowParam: string | undefined,
  seen: Set<string>,
): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Literal") return true;
  if (node.type === "Identifier" && typeof node.name === "string") {
    if (rowParam !== undefined && node.name === rowParam) return true;
    if (topLevelConsts.has(node.name)) return true;
    return false;
  }
  if (node.type === "MemberExpression") {
    return isStaticConstExpression(node.object, topLevelConsts, rowParam, seen);
  }
  if (node.type === "TemplateLiteral") {
    return nodesOf(node.expressions).every((expr) => isStaticConstExpression(expr, topLevelConsts, rowParam, seen));
  }
  if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    return isStaticConstExpression(node.argument, topLevelConsts, rowParam, seen);
  }
  if (
    node.type === "BinaryExpression" &&
    (node.operator === "+" || node.operator === "-" || node.operator === "*" || node.operator === "/")
  ) {
    return (
      isStaticConstExpression(node.left, topLevelConsts, rowParam, seen) &&
      isStaticConstExpression(node.right, topLevelConsts, rowParam, seen)
    );
  }
  return false;
}

function isDynamicLabelExpr(
  raw: unknown,
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
  rowParam: string | undefined,
  dynamicLabelVars: ReadonlySet<string>,
): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "ConditionalExpression") return true;
  if (node.type === "Identifier" && typeof node.name === "string" && dynamicLabelVars.has(node.name)) {
    return true;
  }
  if (node.type === "TemplateLiteral") {
    const expressions = nodesOf(node.expressions);
    if (expressions.length === 0) return false;
    return expressions.some((expr) => !isStaticConstExpression(expr, topLevelConsts, rowParam, new Set()));
  }
  return false;
}

function collectLocalJudgeAgents(program: SyntaxNode): ReadonlySet<string> {
  const names = new Set<string>();
  for (const stmt of nodesOf(program.body)) {
    const decl = stmt.type === "ExportNamedDeclaration" && syntaxNode(stmt.declaration) ? stmt.declaration : stmt;
    if (decl.type === "VariableDeclaration") {
      for (const item of nodesOf(decl.declarations)) {
        const name = identifierName(item.id);
        const init = unwrap(item.init);
        if (name !== undefined && init?.type === "CallExpression" && calleeName(init) === "defineJudgeAgent") {
          names.add(name);
        }
      }
    }
  }
  return names;
}

interface WalkContext {
  readonly inScoreEval: boolean;
  readonly inTestFn: boolean;
  readonly inWaitingBranch: boolean;
  readonly contextParam: string | undefined;
  readonly rowParam: string | undefined;
  readonly staticArrays: ReadonlySet<string>;
  readonly filterVars: ReadonlySet<string>;
  readonly filterLengthVars: ReadonlySet<string>;
  readonly slicedVars: ReadonlySet<string>;
  readonly secretVars: ReadonlySet<string>;
  readonly localConsts: ReadonlyMap<string, SyntaxNode>;
  readonly definedGuardedTexts: ReadonlySet<string>;
  readonly dynamicWeightVars: ReadonlySet<string>;
  readonly dynamicLabelVars: ReadonlySet<string>;
  readonly judgeAgentHandles: ReadonlySet<string>;
  readonly testHasSend: boolean;
  readonly sendState: { seenSend: boolean };
}

/**
 * Pure single-file AST linter for Eval, Eval Group, Experiment, Config, and
 * project-local helper/adapter source files.
 */
export function lintSourceFile(input: LintSourceInput): readonly LintDiagnostic[] {
  let program: SyntaxNode;
  let suppressions: SuppressionIndex;
  if (input.parsed !== undefined) {
    program = input.parsed.program;
    suppressions = input.parsed.suppressions;
  } else {
    try {
      const parsed = parseLintSource(input.file, input.source);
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
  }

  const diagnostics: LintDiagnostic[] = [];
  const reportedChains = new WeakSet<SyntaxNode>();
  const reportedIfChains = new WeakSet<SyntaxNode>();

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
  const topLevelConstInits = collectTopLevelConsts(program);
  const topLevelStaticArrays = new Set<string>();
  const topLevelSecretVars = new Set<string>();
  const localJudgeAgents = collectLocalJudgeAgents(program);

  for (const [name, init] of topLevelConstInits) {
    if (isStaticTableArray(init)) topLevelStaticArrays.add(name);
    if (findSecretEnvInExpr(init, topLevelSecretVars) !== undefined) topLevelSecretVars.add(name);
  }

  // Rule: eval/missing-default-export
  if (input.kind === "eval" && !hasDefaultExport(program)) {
    let offset = 0;
    let detail = "Eval entry file has no default export.";
    for (const stmt of topLevelStatements) {
      if (stmt.type === "ExportNamedDeclaration" && syntaxNode(stmt.declaration)) {
        let foundEvalCall = false;
        walkSyntax(stmt.declaration, (inner) => {
          if (inner.type === "CallExpression") {
            const name = calleeName(inner);
            if (name !== undefined && EVAL_DEFINITION_CALLEES.has(name)) foundEvalCall = true;
          }
        });
        if (foundEvalCall) {
          offset = stmt.start;
          detail = "Eval definition uses a named export instead of export default.";
          break;
        }
      }
    }
    emit(
      "eval/missing-default-export",
      offset,
      detail,
      "Use export default defineEval({...}) / defineScoreEval({...}) so niceeval discovers this eval.",
    );
  }

  // Rule: taste/wrapped-definition (eval, eval-group, and experiment entries)
  if (input.kind === "eval" || input.kind === "eval-group" || input.kind === "experiment") {
    const stmt = defaultExportNode(program);
    if (stmt !== undefined) {
      const rawDecl = unwrap(stmt.declaration);
      const resolvedDecl =
        rawDecl?.type === "Identifier" && typeof rawDecl.name === "string"
          ? (topLevelConstInits.get(rawDecl.name) ?? rawDecl)
          : rawDecl;
      if (resolvedDecl?.type === "CallExpression") {
        const callee = unwrap(resolvedDecl.callee);
        let direct = false;
        let isDefineExperiment = false;
        if (callee?.type === "Identifier" && typeof callee.name === "string") {
          direct = DIRECT_DEFINITION_CALLEES.has(callee.name);
          isDefineExperiment = callee.name === "defineExperiment";
        } else if (callee?.type === "MemberExpression") {
          const prop = uncomputedMemberProperty(callee);
          direct = prop !== undefined && (DIRECT_DEFINITION_CALLEES.has(prop) || prop === "map");
          isDefineExperiment = prop === "defineExperiment";
        }
        if (!direct && input.kind === "eval" && isObjectFromEntriesMap(resolvedDecl, topLevelConstInits)) {
          direct = true;
        }

        if (!direct) {
          const targetName = calleeName(resolvedDecl) ?? "factory";
          const expected =
            input.kind === "experiment"
              ? "defineExperiment({...})"
              : input.kind === "eval-group"
                ? "defineEvalGroup({...})"
                : "defineEval({...}) or defineScoreEval({...})";
          emit(
            "taste/wrapped-definition",
            stmt.start,
            `Default export wraps the ${input.kind} definition inside ${targetName}(...).`,
            `Expand ${expected} directly in the entry file so readers see the full definition without jumping through a factory.`,
          );
        } else if (isDefineExperiment) {
          const arg0 = unwrap(callArguments(resolvedDecl)[0]);
          const resolvedArg0 =
            arg0?.type === "Identifier" && typeof arg0.name === "string"
              ? (topLevelConstInits.get(arg0.name) ?? arg0)
              : arg0;
          if (resolvedArg0?.type === "CallExpression") {
            const factoryName = calleeName(resolvedArg0) ?? "factory";
            emit(
              "taste/wrapped-definition",
              resolvedArg0.start,
              `defineExperiment() receives a factory call ${factoryName}(...) instead of an inline object literal.`,
              "Write defineExperiment({ ... }) directly with explicit fields instead of hiding config inside a factory call.",
            );
          }
        }
      }
    }
  }

  // Config-file rules: config/non-declarative-env-load, config/hardcoded-remote-url, config/judge-missing-context-window
  if (input.kind === "config") {
    const walkConfig = (node: SyntaxNode, inFn: boolean): void => {
      if (
        node.type === "FunctionDeclaration" ||
        node.type === "FunctionExpression" ||
        node.type === "ArrowFunctionExpression"
      ) {
        for (const child of childNodes(node)) walkConfig(child, true);
        return;
      }
      if (node.type === "CallExpression") {
        const callee = unwrap(node.callee);
        const args = callArguments(node);

        // config/non-declarative-env-load
        if (!inFn) {
          const isLoadEnv =
            (callee?.type === "Identifier" && callee.name === "loadEnvFile") ||
            (callee?.type === "MemberExpression" &&
              identifierName(callee.object) === "process" &&
              uncomputedMemberProperty(callee) === "loadEnvFile");
          if (isLoadEnv) {
            emit(
              "config/non-declarative-env-load",
              node.start,
              "Top-level loadEnvFile() in niceeval.config.ts executes imperative environment side effects.",
              "Keep niceeval.config.ts declarative and rely on NiceEval's automatic .env loading or shell environment.",
            );
          }
        }

        // config/hardcoded-remote-url
        if (calleeName(node) === "Remote" && args.length >= 1) {
          const obj = unwrap(args[0]);
          if (obj?.type === "ObjectExpression") {
            const urlProp = objectProperty(obj, "url");
            if (urlProp !== undefined && syntaxNode(urlProp.value)) {
              const urlVal = staticString(urlProp.value);
              if (urlVal !== undefined && /^https?:\/\//iu.test(urlVal) && !isLocalhostUrl(urlVal)) {
                emit(
                  "config/hardcoded-remote-url",
                  urlProp.start,
                  `Remote({ url: ${JSON.stringify(urlVal)} }) hardcodes a non-localhost reporting endpoint.`,
                  "Read the Remote url from an environment variable (for example process.env.NICEEVAL_REPORT_URL) so contributors do not upload unintentionally.",
                );
              }
            }
          }
        }

        // config/judge-missing-context-window
        if (calleeName(node) === "OpenAIProvider" && args.length >= 1) {
          const obj = unwrap(args[0]);
          if (
            obj?.type === "ObjectExpression" &&
            hasObjectPropertyDeep(obj, "baseUrl") &&
            !hasObjectPropertyDeep(obj, "contextWindow")
          ) {
            emit(
              "config/judge-missing-context-window",
              node.start,
              "OpenAIProvider with custom baseUrl omits contextWindow.",
              "Set an explicit contextWindow (for example 128_000) so NiceEval budgets judge material safely for custom endpoints.",
            );
          }
        }
      }

      for (const child of childNodes(node)) walkConfig(child, inFn);
    };
    walkConfig(program, false);
    return diagnostics.toSorted(compareDiagnostics);
  }

  // Helper/adapter-specific + shared rules
  const checkSecretEnvCall = (node: SyntaxNode, ctx: WalkContext): void => {
    const name = calleeName(node);
    const args = callArguments(node);
    if (name === undefined || args.length === 0) return;

    let inspectedArg: SyntaxNode | undefined;
    if (
      name === "send" ||
      name === "defineUser" ||
      name === "shell" ||
      name === "runShell" ||
      name === "runShellOrThrow"
    ) {
      inspectedArg = args[0];
    } else if (name === "writeText" && args.length >= 2) {
      inspectedArg = args[1];
    }
    if (inspectedArg === undefined) return;

    const leaked = findSecretEnvInExpr(inspectedArg, ctx.secretVars);
    if (leaked !== undefined) {
      emit(
        "security/secret-env-in-prompt-or-layer",
        node.start,
        `Secret environment value (${leaked}) is interpolated into ${name}(...).`,
        "Pass credentials through secretEnv() or provider runtime credential hooks instead of embedding secrets into prompts, files, or shell commands.",
      );
    }
  };

  const checkOpenAIProviderContextWindow = (node: SyntaxNode): void => {
    if (calleeName(node) !== "OpenAIProvider") return;
    const obj = unwrap(callArguments(node)[0]);
    if (
      obj?.type === "ObjectExpression" &&
      hasObjectPropertyDeep(obj, "baseUrl") &&
      !hasObjectPropertyDeep(obj, "contextWindow")
    ) {
      emit(
        "config/judge-missing-context-window",
        node.start,
        "OpenAIProvider with custom baseUrl omits contextWindow.",
        "Set an explicit contextWindow (for example 128_000) so NiceEval budgets judge material safely for custom endpoints.",
      );
    }
  };

  const checkCommonAssertionAndEvidenceRules = (node: SyntaxNode, ctx: WalkContext): void => {
    // assertion/missing-data-zero-fallback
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
        "Pass the usage metric directly to t.check() / t.maxTokens() / t.maxCost() or omit missing usage so unavailable data does not read as zero.",
      );
    }

    // assertion/missing-evidence-coercion: (x?.y ?? 0) === 0 / <= 0
    if (
      node.type === "BinaryExpression" &&
      (node.operator === "===" || node.operator === "==" || node.operator === "<=" || node.operator === ">=")
    ) {
      const leftCoerced =
        (node.operator === "===" || node.operator === "==" || node.operator === "<=") &&
        isOptionalZeroFallback(node.left) &&
        isZeroLiteral(node.right);
      const rightCoerced =
        (node.operator === "===" || node.operator === "==" || node.operator === ">=") &&
        isZeroLiteral(node.left) &&
        isOptionalZeroFallback(node.right);
      if (leftCoerced || rightCoerced) {
        emit(
          "assertion/missing-evidence-coercion",
          node.start,
          `Optional expression coerced with ?? 0 is compared against 0 using "${String(node.operator)}".`,
          "Keep missing values undefined and assert them with structured matchers so missing evidence stays unavailable instead of passing as zero.",
        );
      }
    }

    // assertion/missing-evidence-coercion: toolCalls?.some(...) ?? false
    if (isOptionalCollectionFallback(node, ctx.inTestFn)) {
      emit(
        "assertion/missing-evidence-coercion",
        node.start,
        "Optional collection predicate coerces missing evidence into a boolean fallback.",
        "Use structured collection matchers (such as calledTool(), some(), or countWhere()) so missing evidence remains unavailable.",
      );
    }

    if (node.type === "CallExpression") {
      const name = calleeName(node);
      const args = callArguments(node);

      // assertion/map-value-is-defined
      if (name === "mapValue" && args.length >= 2) {
        const matcherArg = args[args.length - 1]!;
        if (containsDirectIsDefined(matcherArg)) {
          emit(
            "assertion/map-value-is-defined",
            node.start,
            "mapValue(..., isDefined()) can never fail as mismatched because mapValue intercepts null/undefined as unavailable first.",
            "Check the value directly with t.check(expr, isDefined()) or assert a meaningful property inside mapValue().",
          );
        }
      }

      // assertion/missing-evidence-coercion: readText(...).catch(() => "")
      if (isReadTextEmptyCatch(node)) {
        emit(
          "assertion/missing-evidence-coercion",
          node.start,
          'readText(...).catch(() => "") silently turns a missing file or read failure into an empty string.',
          "Check pathExists() or handle missing files explicitly instead of coercing read failures into empty strings.",
        );
      }

      // assertion/missing-evidence-coercion: .check(x ?? <non-zero-number>, ...)
      const callee = unwrap(node.callee);
      if (callee?.type === "MemberExpression" && uncomputedMemberProperty(callee) === "check" && args.length >= 1) {
        const firstArg = unwrap(args[0]);
        if (
          firstArg?.type === "LogicalExpression" &&
          (firstArg.operator === "??" || firstArg.operator === "||") &&
          isNonZeroNumberLiteral(firstArg.right)
        ) {
          emit(
            "assertion/missing-evidence-coercion",
            firstArg.start,
            "Coercing a missing value to a sentinel number inside .check() hides unavailable evidence.",
            "Pass the raw value directly to .check(value, matcher) so missing values surface as unavailable.",
          );
        }
      }

      // assertion/nullable-equals-expected: equals(foo?.bar)
      if (name === "equals" && args.length >= 1) {
        const arg0 = args[0]!;
        if (containsOptionalChain(arg0)) {
          const rawText = input.source.slice(arg0.start, arg0.end).trim();
          const rootObj = unwrap(arg0);
          const rootText =
            rootObj?.type === "MemberExpression" && syntaxNode(rootObj.object)
              ? input.source.slice(rootObj.object.start, rootObj.object.end).trim()
              : undefined;
          const guarded =
            ctx.definedGuardedTexts.has(rawText) || (rootText !== undefined && ctx.definedGuardedTexts.has(rootText));
          if (!guarded) {
            emit(
              "assertion/nullable-equals-expected",
              node.start,
              `equals(${rawText}) accepts undefined when the optional chain evaluates to undefined.`,
              "Guard the expected value with isDefined() (or pair equals(...) with isDefined() inside and(...)) or provide an explicit non-matching fallback.",
            );
          }
        }
      }
    }
  };

  if (input.kind === "experiment" || input.kind === "eval-group") {
    const expCtx: WalkContext = {
      inScoreEval: false,
      inTestFn: false,
      inWaitingBranch: false,
      contextParam: undefined,
      rowParam: undefined,
      staticArrays: topLevelStaticArrays,
      filterVars: new Set(),
      filterLengthVars: new Set(),
      slicedVars: new Set(),
      secretVars: topLevelSecretVars,
      localConsts: topLevelConstInits,
      definedGuardedTexts: new Set(),
      dynamicWeightVars: new Set(),
      dynamicLabelVars: new Set(),
      judgeAgentHandles: new Set(),
      testHasSend: false,
      sendState: { seenSend: false },
    };
    walkSyntax(program, (node) => {
      if (node.type === "CallExpression") {
        checkSecretEnvCall(node, expCtx);
        checkOpenAIProviderContextWindow(node);
      }
    });
    return diagnostics.toSorted(compareDiagnostics);
  }

  if (input.kind === "helper") {
    const helperCtx: WalkContext = {
      inScoreEval: false,
      inTestFn: false,
      inWaitingBranch: false,
      contextParam: undefined,
      rowParam: undefined,
      staticArrays: topLevelStaticArrays,
      filterVars: new Set(),
      filterLengthVars: new Set(),
      slicedVars: new Set(),
      secretVars: topLevelSecretVars,
      localConsts: topLevelConstInits,
      definedGuardedTexts: new Set(),
      dynamicWeightVars: new Set(),
      dynamicLabelVars: new Set(),
      judgeAgentHandles: new Set(),
      testHasSend: false,
      sendState: { seenSend: false },
    };

    const walkHelper = (node: SyntaxNode): void => {
      // taste/private-store-access
      if (node.type === "Literal" && typeof node.value === "string" && PRIVATE_STORE_PATH_PATTERN.test(node.value)) {
        emit(
          "taste/private-store-access",
          node.start,
          `Helper directly references private NiceEval store path ${JSON.stringify(node.value)}.`,
          "Read evaluation results through public niceeval show --json or niceeval view commands instead of accessing .niceeval/ directly.",
        );
      } else if (node.type === "TemplateLiteral") {
        const joined = staticOrTemplateText(node);
        if (joined !== undefined && PRIVATE_STORE_PATH_PATTERN.test(joined)) {
          emit(
            "taste/private-store-access",
            node.start,
            "Helper directly references private .niceeval/ store path in a template literal.",
            "Read evaluation results through public niceeval show --json or niceeval view commands instead of accessing .niceeval/ directly.",
          );
        }
      }

      checkCommonAssertionAndEvidenceRules(node, helperCtx);

      if (node.type === "CallExpression") {
        checkSecretEnvCall(node, helperCtx);
        checkOpenAIProviderContextWindow(node);

        // taste/hidden-assertion-helper
        const callee = unwrap(node.callee);
        if (callee?.type === "MemberExpression") {
          const method = uncomputedMemberProperty(callee);
          if (method !== undefined && HIDDEN_HELPER_METHODS.has(method)) {
            const chain = fluentMethodChain(node);
            const root = chain[0];
            const receiverId = identifierName(callee.object);
            const isLikelyAssertionCall =
              method !== "score" ||
              (root !== undefined && ASSERTION_ROOT_METHODS.has(root.method)) ||
              (receiverId !== undefined && /^(?:t|ctx|turn|session|handle|review)$/u.test(receiverId));

            if (isLikelyAssertionCall && !reportedChains.has(node)) {
              reportedChains.add(node);
              emit(
                "taste/hidden-assertion-helper",
                node.start,
                `Helper file calls .${method}() outside an eval entry.`,
                "Keep scoring, gating, and judge assertions directly in each eval's test(t) so reviewers can read all criteria in one file.",
              );
            }
          }
        }
      }

      for (const child of childNodes(node)) walkHelper(child);
    };

    walkHelper(program);
    return diagnostics.toSorted(compareDiagnostics);
  }

  // Eval file traversal (`input.kind === "eval"`)
  const walkBlock = (statements: readonly SyntaxNode[], ctx: WalkContext): void => {
    const localArrays = new Set(ctx.staticArrays);
    const filterVars = new Set(ctx.filterVars);
    const filterLengthVars = new Set(ctx.filterLengthVars);
    const slicedVars = new Set(ctx.slicedVars);
    const secretVars = new Set(ctx.secretVars);
    const localConsts = new Map(ctx.localConsts);
    const definedGuardedTexts = new Set(ctx.definedGuardedTexts);

    const nextCtx = (): WalkContext => ({
      ...ctx,
      staticArrays: localArrays,
      filterVars,
      filterLengthVars,
      slicedVars,
      secretVars,
      localConsts,
      definedGuardedTexts,
    });

    for (let idx = 0; idx < statements.length; idx++) {
      const stmt = statements[idx]!;

      // Update local lexical tracking before walking this statement
      if (stmt.type === "VariableDeclaration") {
        for (const item of nodesOf(stmt.declarations)) {
          const name = identifierName(item.id);
          if (name === undefined) continue;
          const init = unwrap(item.init);
          if (stmt.kind === "const" && init !== undefined) {
            localConsts.set(name, init);
            if (isStaticTableArray(init)) localArrays.add(name);
            else localArrays.delete(name);
          }
          if (isFilterCall(init)) filterVars.add(name);
          else filterVars.delete(name);

          if (isFilterDotLength(init, filterVars, filterLengthVars)) filterLengthVars.add(name);
          else filterLengthVars.delete(name);

          if (init?.type === "CallExpression") {
            const c = unwrap(init.callee);
            if (c?.type === "MemberExpression" && uncomputedMemberProperty(c) === "slice") {
              slicedVars.add(name);
            } else {
              slicedVars.delete(name);
            }
          } else {
            slicedVars.delete(name);
          }

          if (findSecretEnvInExpr(init, secretVars) !== undefined) secretVars.add(name);
          else secretVars.delete(name);
        }
      }

      // Check conditional-registration on IfStatement with knowledge of trailing sibling statements
      if (ctx.inTestFn && stmt.type === "IfStatement" && !reportedIfChains.has(stmt)) {
        const trailingStmts = statements.slice(idx + 1);
        checkIfChainRegistration(stmt, trailingStmts, ctx);
      }

      walk(stmt, nextCtx());

      // Record expressions checked with isDefined() so subsequent equals(foo?.bar) in the same block is guarded
      if (stmt.type === "ExpressionStatement") {
        const rawExpr = unwrap(stmt.expression);
        const expr = rawExpr?.type === "AwaitExpression" ? unwrap(rawExpr.argument) : rawExpr;
        if (expr?.type === "CallExpression") {
          const chain = fluentMethodChain(expr);
          const root = chain[0];
          if (root !== undefined && (root.method === "check" || root.method === "require")) {
            const checkArgs = callArguments(root.call);
            if (checkArgs.length >= 2 && containsDirectIsDefined(checkArgs[1])) {
              const targetArg = checkArgs[0]!;
              definedGuardedTexts.add(input.source.slice(targetArg.start, targetArg.end).trim());
            }
          }
        }
      }
    }
  };

  const checkIfChainRegistration = (
    ifStmt: SyntaxNode,
    trailingStatements: readonly SyntaxNode[],
    ctx: WalkContext,
  ): void => {
    const branches: SyntaxNode[] = [];
    let current: SyntaxNode | undefined = ifStmt;
    let hasFinalElse = false;

    while (current !== undefined && current.type === "IfStatement") {
      reportedIfChains.add(current);
      if (syntaxNode(current.consequent)) branches.push(current.consequent);
      const alt: SyntaxNode | undefined = syntaxNode(current.alternate) ? current.alternate : undefined;
      if (alt === undefined) {
        hasFinalElse = false;
        break;
      }
      if (alt.type === "IfStatement") {
        current = alt;
        continue;
      }
      branches.push(alt);
      hasFinalElse = true;
      break;
    }

    const summaries = branches.map((branch) => summarizeBranchAssertions(branch, ctx.contextParam));
    const anyScoredOrGated = summaries.some((s) => s.hasScoredOrGated);
    if (!anyScoredOrGated) return;

    if (!hasFinalElse) {
      // Allow early-return/skip/throw guard when trailing statements register the exact same static labels
      if (summaries.length === 1 && summaries[0]!.terminatesAttempt && trailingStatements.length > 0) {
        const fallthroughBlock: SyntaxNode = {
          type: "BlockStatement",
          start: trailingStatements[0]!.start,
          end: trailingStatements.at(-1)!.end,
          body: trailingStatements,
        };
        const fallthrough = summarizeBranchAssertions(fallthroughBlock, ctx.contextParam);
        if (
          fallthrough.hasScoredOrGated &&
          summaries[0]!.staticLabels.length > 0 &&
          summaries[0]!.staticLabels.join("\0") === fallthrough.staticLabels.join("\0")
        ) {
          return;
        }
      }
      emit(
        "assertion/conditional-registration",
        ifStmt.start,
        "Conditional if branch registers .score() or .gate() assertions without a matching else branch.",
        "Register the same assertion slot unconditionally (or provide a matching else branch with identical labels) so score totals stay comparable across runs.",
      );
      return;
    }

    // With final else: ignore branches that terminate the attempt via throw/skip without registering assertions
    const nonSkipping = summaries.filter((s) => !(s.terminatesAttempt && !s.hasAnyAssertion));
    if (nonSkipping.length < 2) return;

    const someMissingScoredOrGated = nonSkipping.some((s) => !s.hasScoredOrGated);
    if (someMissingScoredOrGated) {
      emit(
        "assertion/conditional-registration",
        ifStmt.start,
        "if/else branches asymmetrically register .score() or .gate() assertions.",
        "Ensure every branch registers the same scored/gated assertion slots (using measured(null, { unavailable }) when evidence is missing).",
      );
      return;
    }

    const labelSignatures = nonSkipping.map((s) => s.staticLabels.join("\0"));
    const allHaveLabels = nonSkipping.every((s) => s.staticLabels.length > 0);
    if (allHaveLabels && new Set(labelSignatures).size > 1) {
      emit(
        "assertion/conditional-registration",
        ifStmt.start,
        "if/else branches register assertions with divergent .label() values.",
        "Keep assertion labels identical across branches so per-criterion score comparisons align across runs.",
      );
    }
  };

  const walk = (node: SyntaxNode, ctx: WalkContext): void => {
    // Track entering defineEval / defineScoreEval / defineDataset / defineScoreDataset test(t)
    if (node.type === "CallExpression") {
      const name = calleeName(node);
      if (name !== undefined && EVAL_DEFINITION_CALLEES.has(name)) {
        const isScore = SCORE_DEFINITION_CALLEES.has(name);
        const args = callArguments(node);
        const configArg = unwrap(args[0]);
        if (configArg?.type === "ObjectExpression") {
          for (const prop of nodesOf(configArg.properties)) {
            if (isEvalTestProperty(prop) && syntaxNode(prop.value)) {
              const { contextParam, rowParam } = extractTestParamNames(prop.value);
              const testCtx: WalkContext = {
                ...ctx,
                inScoreEval: isScore,
                inTestFn: true,
                inWaitingBranch: false,
                contextParam,
                rowParam,
                dynamicWeightVars: collectConditionalAssignedVars(prop.value),
                dynamicLabelVars: collectDynamicLabelVars(prop.value, topLevelConstInits, rowParam),
                judgeAgentHandles: collectAgentJudgeHandles(prop.value, contextParam, localJudgeAgents),
                testHasSend: hasSendCallInNode(prop.value),
                sendState: { seenSend: false },
              };
              walk(prop.value, testCtx);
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

    // Track if/else without BlockStatement for assertion/conditional-registration (already handled at BlockStatement level,
    // also handle nested single-statement if inside else/loop)
    if (ctx.inTestFn && node.type === "IfStatement" && !reportedIfChains.has(node)) {
      checkIfChainRegistration(node, [], ctx);
    }

    // Rule: assertion/awaited-non-control (any AwaitExpression awaiting a synchronous assertion chain)
    if (ctx.inTestFn && node.type === "AwaitExpression") {
      const arg = unwrap(node.argument);
      if (arg?.type === "CallExpression") {
        const chain = fluentMethodChain(arg);
        if (chain.length > 0) {
          const root = chain[0]!;
          const isAssertionRoot =
            ASSERTION_ROOT_METHODS.has(root.method) ||
            (root.method === "score" &&
              (identifierName(root.receiver) === ctx.contextParam || identifierName(root.receiver) === "t"));
          const hasControl = chain.some((link) => link.method === "require" || link.method === "orStop");
          if (isAssertionRoot && !hasControl) {
            emit(
              "assertion/awaited-non-control",
              node.start,
              `await on .${root.method}() has no effect because assertion handles are synchronous unless chained with .require() or .orStop().`,
              "Remove await, or chain .require() / .orStop() if failure should stop execution immediately.",
            );
          }
        }
      }
    }

    // Statement-level assertion & sandbox setup checks
    if (node.type === "ExpressionStatement") {
      const rawExpr = unwrap(node.expression);
      const isAwaited = rawExpr?.type === "AwaitExpression";
      const expr = isAwaited ? unwrap(rawExpr.argument) : rawExpr;
      if (expr?.type === "CallExpression") {
        // Rule: eval/unchecked-sandbox-setup
        if (ctx.inTestFn) {
          const callee = unwrap(expr.callee);
          if (callee?.type === "MemberExpression") {
            const method = uncomputedMemberProperty(callee);
            if (method !== undefined && SANDBOX_UNCHECKED_METHODS.has(method) && isSandboxReceiver(callee.object)) {
              emit(
                "eval/unchecked-sandbox-setup",
                expr.start,
                `Bare ${method}() discards its CommandResult and ignores non-zero exit codes.`,
                `Use ${method}OrThrow(...) for setup commands, or bind the CommandResult and check it with commandSucceeded().`,
              );
            }
          }
        }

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
              "Add await before this call so a failing prerequisite stops execution immediately.",
            );
          }

          if (ctx.inScoreEval && ctx.inTestFn) {
            const root = chain[0]!;
            if (hasOrStop && !hasGate && !hasRequire && !hasScore && ASSERTION_ROOT_METHODS.has(root.method)) {
              emit(
                "assertion/score-eval-ungated-or-stop",
                expr.start,
                ".orStop() in defineScoreEval stops execution without gating or scoring the verdict.",
                "Use await handle.require(), chain .gate().orStop(), or attach .score(points).orStop() so stop conditions have explicit scoring/gating semantics.",
              );
            } else if (ASSERTION_ROOT_METHODS.has(root.method) && !hasScore && !hasGate && !hasRequire && !hasOrStop) {
              emit(
                "assertion/score-eval-dangling-check",
                expr.start,
                `Assertion .${root.method}() in defineScoreEval has no .score(), .gate(), or .require().`,
                "Attach .score(points), .gate(), or await ...require() so this assertion explicitly contributes to scoring or verdict gating.",
              );
            }
          }
        }
      }
    }

    // Handle `and(..., isDefined(), ..., equals(foo?.bar))` pairing before descending into children
    if (node.type === "CallExpression" && calleeName(node) === "and") {
      const args = callArguments(node);
      if (args.some((arg) => containsDirectIsDefined(arg))) {
        const pairedTexts = new Set(ctx.definedGuardedTexts);
        for (const arg of args) {
          if (arg.type === "CallExpression" && calleeName(arg) === "equals") {
            const eqArg = callArguments(arg)[0];
            if (eqArg !== undefined) {
              pairedTexts.add(input.source.slice(eqArg.start, eqArg.end).trim());
            }
          }
        }
        const pairedCtx: WalkContext = { ...ctx, definedGuardedTexts: pairedTexts };
        for (const child of childNodes(node)) walk(child, pairedCtx);
        return;
      }
    }

    checkCommonAssertionAndEvidenceRules(node, ctx);

    // Rule: taste/manual-waiting-loop (while/if status === "waiting")
    if (ctx.inTestFn && (node.type === "WhileStatement" || node.type === "IfStatement") && syntaxNode(node.test)) {
      if (isWaitingComparison(node.test)) {
        emit(
          "taste/manual-waiting-loop",
          node.start,
          'Manual status === "waiting" branching handles agent follow-up questions in test code.',
          "Provide user facts via t.send(prompt, { user }) or t.user(...) so NiceEval drives follow-up answers automatically.",
        );
        // Walk body with inWaitingBranch = true so nested .respond() is also identified in context
        const waitingCtx: WalkContext = { ...ctx, inWaitingBranch: true };
        walk(node.test, ctx);
        if (node.type === "WhileStatement" && syntaxNode(node.body)) {
          walk(node.body, waitingCtx);
        } else if (node.type === "IfStatement") {
          if (syntaxNode(node.consequent)) walk(node.consequent, waitingCtx);
          if (syntaxNode(node.alternate)) walk(node.alternate, ctx);
        }
        return;
      }
    }

    // Rule: taste/loop-registered-assertions (ForOfStatement & ForStatement over static table)
    if (ctx.inTestFn && node.type === "ForOfStatement" && syntaxNode(node.body)) {
      const right = unwrap(node.right);
      const isStaticRight =
        isStaticTableArray(right) ||
        (right?.type === "Identifier" && typeof right.name === "string" && ctx.staticArrays.has(right.name));
      if (isStaticRight && containsLoopAssertion(node.body)) {
        emit(
          "taste/loop-registered-assertions",
          node.start,
          "Assertions are registered in a loop over a static array table.",
          "Write each assertion inline in test(t) with its prompt, score, and label in one place.",
        );
      }
    }

    if (ctx.inTestFn && node.type === "ForStatement" && syntaxNode(node.body)) {
      const refsStatic =
        (syntaxNode(node.test) && referencesStaticArray(node.test, ctx.staticArrays)) ||
        referencesStaticArray(node.body, ctx.staticArrays);
      if (refsStatic && containsLoopAssertion(node.body)) {
        emit(
          "taste/loop-registered-assertions",
          node.start,
          "Assertions are registered in a for-loop over a static array table.",
          "Write each assertion inline in test(t) with its prompt, score, and label in one place.",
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
          "Manual wall-clock timing computed with Date.now().",
          "Use t.elapsedMs with atMost(...) for run duration, or read business time from the application adapter.",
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
          "Use t.elapsedMs with atMost(...) for run duration, or read business time from the application adapter.",
        );
      }
    }

    // Call-level rules
    if (node.type === "CallExpression") {
      checkSecretEnvCall(node, ctx);
      checkOpenAIProviderContextWindow(node);

      if (ctx.inTestFn && isPerformanceNowCall(node)) {
        emit(
          "taste/manual-wall-clock-timing",
          node.start,
          "Manual wall-clock timing with performance.now() inside test(t).",
          "Use t.elapsedMs with atMost(...) for run duration, or read business time from the application adapter.",
        );
      }

      const callee = unwrap(node.callee);
      if (callee?.type === "MemberExpression") {
        const method = uncomputedMemberProperty(callee);
        const args = callArguments(node);

        // Track lexical first .send() inside test(t)
        if (ctx.inTestFn && method === "send") {
          ctx.sendState.seenSend = true;
        }

        // Rule: assertion/score-in-pass-eval & assertion/dynamic-score-weight & taste/boolean-collapsed-check (t.score)
        if (ctx.inTestFn && method === "score") {
          const chain = fluentMethodChain(node);
          const root = chain[0];
          const isDirectContextScore =
            chain.length === 1 &&
            (identifierName(callee.object) === ctx.contextParam || identifierName(callee.object) === "t");
          const isAssertionScore =
            isDirectContextScore ||
            (root !== undefined &&
              (ASSERTION_ROOT_METHODS.has(root.method) ||
                identifierName(root.receiver) === ctx.contextParam ||
                identifierName(root.receiver) === "t"));

          if (isAssertionScore) {
            if (!ctx.inScoreEval) {
              emit(
                "assertion/score-in-pass-eval",
                node.start,
                ".score() is called inside a non-Score defineEval()/defineDataset().",
                "Switch the definition to defineScoreEval() / defineScoreDataset(), or remove .score() in a pass/fail eval.",
              );
            }

            // Dynamic score weight check
            let weightNode: SyntaxNode | undefined;
            if (isDirectContextScore) {
              if (args.length >= 2) {
                const opts = unwrap(args[1]);
                if (opts?.type === "ObjectExpression") {
                  const weightProp = objectProperty(opts, "weight");
                  if (weightProp !== undefined && syntaxNode(weightProp.value)) {
                    weightNode = unwrap(weightProp.value);
                  }
                }
              }
              // taste/boolean-collapsed-check: t.score(cond ? 1 : 0, ...)
              if (args.length >= 1 && isZeroOneTernary(args[0])) {
                emit(
                  "taste/boolean-collapsed-check",
                  node.start,
                  "t.score(cond ? 1 : 0, ...) collapses a condition into a binary 0/1 score without preserving observed evidence.",
                  "Use t.check(observedValue, matcher).score(points) so failures retain the actual observed value.",
                );
              }
            } else if (args.length >= 1) {
              weightNode = unwrap(args[0]);
            }

            if (weightNode !== undefined) {
              const isDynamicWeight =
                weightNode.type === "ConditionalExpression" ||
                (weightNode.type === "Identifier" &&
                  typeof weightNode.name === "string" &&
                  ctx.dynamicWeightVars.has(weightNode.name));
              if (isDynamicWeight) {
                emit(
                  "assertion/dynamic-score-weight",
                  weightNode.start,
                  "Score weight is computed conditionally inside test(t).",
                  "Use a fixed constant weight per criterion so score totals remain comparable across experiments and attempts.",
                );
              }
            }
          }
        }

        // Rule: assertion/constant-check, taste/manual-collection-count, taste/boolean-collapsed-check
        if (method === "check" && args.length >= 1) {
          if (isBooleanLiteral(args[0])) {
            const literal = unwrap(args[0])?.value;
            emit(
              "assertion/constant-check",
              node.start,
              `.check(${String(literal)}, ...) asserts a constant boolean literal instead of an observed fact.`,
              "Pass the real observed value or predicate result to .check(value, matcher) so failures retain evidence.",
            );
          } else if (isFilterDotLength(args[0], ctx.filterVars, ctx.filterLengthVars)) {
            emit(
              "taste/manual-collection-count",
              node.start,
              "Avoid computing .filter(...).length inside .check().",
              "Use countWhere(...) or filterWhere(...) from niceeval/expect so incomplete collections preserve unavailable diagnostics.",
            );
          } else if (args.length >= 2 && isBooleanMatcher(args[1]) && isCollapsedBooleanExpr(args[0])) {
            emit(
              "taste/boolean-collapsed-check",
              node.start,
              ".check() collapses a comparison or predicate into a boolean before matching with equals(true/false) or isTrue()/isFalse().",
              "Pass the underlying value directly to a structured matcher (such as equals(), greaterThan(), includes(), or some()) so mismatch diagnostics show actual values.",
            );
          }
        }

        // Rule: taste/redundant-succeeded-label & assertion/dynamic-label
        if (method === "label" && args.length >= 1) {
          if (!reportedChains.has(node)) {
            const chain = fluentMethodChain(node);
            const hasSucceeded = chain.some((link) => link.method === "succeeded");
            const labelText = staticString(args[0])?.trim();
            if (hasSucceeded && labelText !== undefined && REDUNDANT_SUCCEEDED_LABEL.test(labelText)) {
              reportedChains.add(node);
              emit(
                "taste/redundant-succeeded-label",
                node.start,
                `Redundant label ${JSON.stringify(labelText)} merely restates .succeeded().`,
                "Omit .label() on self-evident .succeeded() checks, or describe the specific business milestone.",
              );
            }
          }

          if (ctx.inTestFn && isDynamicLabelExpr(args[0], topLevelConstInits, ctx.rowParam, ctx.dynamicLabelVars)) {
            emit(
              "assertion/dynamic-label",
              args[0]!.start,
              ".label() constructs a dynamic label from runtime values or a conditional expression.",
              "Keep assertion labels static (or interpolate only top-level constants) so reports and diffs group the same criterion across runs.",
            );
          }
        }

        // Rule: taste/manual-waiting-loop (.respond(...)) — Fix 3: allow deterministic HITL t.respond({ request, optionId })
        if (ctx.inTestFn && method === "respond") {
          const hitlObject = args.length >= 1 && isHitlRespondPayload(args[0], ctx.localConsts);
          if (ctx.inWaitingBranch || !hitlObject) {
            emit(
              "taste/manual-waiting-loop",
              node.start,
              ctx.inWaitingBranch
                ? 'Direct .respond() inside a manual status === "waiting" branch hardcodes dialog orchestration.'
                : "Direct .respond() without a structured { request, optionId } HITL payload hardcodes dialog replies in test(t).",
              "Provide user facts via t.send(prompt, { user }) / t.user(...), or use t.respond({ request, optionId }) for deterministic HITL approvals.",
            );
          }
        }

        // Rule: taste/judge-protocol-in-rubric, taste/judge-truncated-or-filtered-material,
        //       taste/single-item-grade-checklist, assertion/dynamic-grade-criteria
        if (method !== undefined && JUDGE_MATERIAL_METHODS.has(method) && args.length >= 1) {
          const { material, rubric, options } = extractJudgeRubricAndMaterial(method, args);

          // taste/judge-truncated-or-filtered-material
          if (material !== undefined) {
            const issue = findTruncatedOrFilteredMaterial(material, ctx.slicedVars);
            if (issue !== undefined) {
              emit(
                "taste/judge-truncated-or-filtered-material",
                issue.offset,
                issue.kind === "slice"
                  ? `Material passed to .${method}() is manually truncated with .slice().`
                  : `Material passed to .${method}() filters speeches/messages/events before judging.`,
                "Pass the full observed material and rely on NiceEval's contextWindow / maxMaterialBytes budgeting instead of manually slicing or filtering evidence.",
              );
            }
          }

          // assertion/dynamic-grade-criteria
          if (ctx.inTestFn && (method === "judge" || method === "grade") && rubric !== undefined) {
            const unwrappedRubric = unwrap(rubric);
            const isDynamicRubric =
              unwrappedRubric?.type === "ConditionalExpression" ||
              (unwrappedRubric?.type === "Identifier" &&
                typeof unwrappedRubric.name === "string" &&
                ctx.dynamicWeightVars.has(unwrappedRubric.name));
            if (isDynamicRubric) {
              emit(
                "assertion/dynamic-grade-criteria",
                rubric.start,
                `.${method}() selects rubric criteria dynamically with a conditional expression.`,
                "Keep judge/grade criteria static per eval (or split into separate evals) so criterion identity stays deterministic across runs.",
              );
            }
          }

          // taste/single-item-grade-checklist
          if (method === "grade" && rubric !== undefined) {
            const unwrappedRubric = unwrap(rubric);
            if (
              unwrappedRubric?.type === "ArrayExpression" &&
              nodesOf(unwrappedRubric.elements).length === 1 &&
              nodesOf(unwrappedRubric.elements)[0]?.type !== "SpreadElement"
            ) {
              emit(
                "taste/single-item-grade-checklist",
                rubric.start,
                ".grade() uses a single-item checklist array.",
                "Use .judge(criterion) for a single binary criterion, or reserve .grade([...]) for multi-item checklists / anchored scoring.",
              );
            }
          }

          // taste/judge-protocol-in-rubric (Y/N in judge, prose 0-1 scale in judge or grade without anchors)
          if ((method === "judge" || method === "grade") && rubric !== undefined) {
            const rubricText = staticOrTemplateText(rubric);
            if (rubricText !== undefined) {
              if (method === "judge" && JUDGE_YN_PROTOCOL_PATTERN.test(rubricText)) {
                emit(
                  "taste/judge-protocol-in-rubric",
                  node.start,
                  "Binary .judge() rubric embeds explicit Y/N or YES/NO protocol instructions.",
                  "Write the binary criterion as a plain statement; NiceEval manages the judge verdict protocol.",
                );
              } else {
                const hasAnchors = options !== undefined && hasObjectPropertyDeep(options, "anchors");
                if (!hasAnchors && JUDGE_PROSE_SCALE_PATTERN.test(rubricText)) {
                  emit(
                    "taste/judge-protocol-in-rubric",
                    node.start,
                    method === "judge"
                      ? "Binary .judge() rubric embeds prose 0-1 scoring instructions."
                      : ".grade() rubric embeds prose 0-1 scoring instructions without structured anchors.",
                    "Use .grade(material, rubric, { anchors: [...] }) for graded criteria instead of writing 0-1 scoring scales in prose.",
                  );
                }
              }
            }
          }
        }

        // Rule: taste/agent-judge-warmup-chat
        if (ctx.inTestFn && method === "chat") {
          const objId = identifierName(callee.object);
          if (objId !== undefined && ctx.judgeAgentHandles.has(objId)) {
            emit(
              "taste/agent-judge-warmup-chat",
              node.start,
              `Warmup ${objId}.chat(...) call adds an extra judge turn inside test(t).`,
              "Pass background context through defineJudgeAgent({ instructions }) or reviewer(t, { instructions, context }) instead of a warmup .chat() call.",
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
              "Assertions are registered in .forEach() over a static array table.",
              "Write each assertion inline in test(t) with its prompt, score, and label in one place.",
            );
          }
        }

        // Rules: taste/manual-git-diff-check & sandbox/setup-in-test
        if (ctx.inTestFn) {
          const execInfo = isSandboxExecCall(node);
          if (execInfo !== undefined) {
            const gitCmd = extractGitDiffCommand(execInfo.method, args);
            if (gitCmd !== undefined) {
              emit(
                "taste/manual-git-diff-check",
                node.start,
                `Running "${gitCmd}" inside test(t) manually inspects workspace changes.`,
                "Use native t.sandbox.noChanges(), changedOnlyWithin(), unchangedWithin(), or fileChanged() assertions instead.",
              );
            }

            if (ctx.testHasSend && !ctx.sendState.seenSend) {
              const setupCmd = extractSetupInTestCommand(execInfo.method, args);
              if (setupCmd !== undefined) {
                emit(
                  "sandbox/setup-in-test",
                  node.start,
                  `Pre-send environment setup "${setupCmd}" runs inside test(t) before t.send().`,
                  "Move repository cloning and package installation into sandboxLayer().before(...) so setup is cacheable and excluded from attempt timing.",
                );
              }
            }
          }
        }
      }
    }

    for (const child of childNodes(node)) walk(child, ctx);
  };

  walkBlock(topLevelStatements, {
    inScoreEval: false,
    inTestFn: false,
    inWaitingBranch: false,
    contextParam: undefined,
    rowParam: undefined,
    staticArrays: topLevelStaticArrays,
    filterVars: new Set(),
    filterLengthVars: new Set(),
    slicedVars: new Set(),
    secretVars: topLevelSecretVars,
    localConsts: topLevelConstInits,
    definedGuardedTexts: new Set(),
    dynamicWeightVars: new Set(),
    dynamicLabelVars: new Set(),
    judgeAgentHandles: new Set(),
    testHasSend: false,
    sendState: { seenSend: false },
  });

  return diagnostics.toSorted(compareDiagnostics);
}
