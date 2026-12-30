// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { childNodes, sourcePosition, syntaxNode, walkSyntax, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  collectBindingNames,
  identifierName,
  nodesOf,
  objectProperty,
  staticNumber,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";
import { isFunctionNode, type EmitDiagnostic } from "./eval-body.ts";
import { isSuppressed, type SuppressionIndex } from "./suppressions.ts";

/** Methods whose result is always a boolean, whatever their receiver. */
export const BOOLEAN_PREDICATE_METHODS: ReadonlySet<string> = new Set([
  "some",
  "every",
  "includes",
  "startsWith",
  "endsWith",
  "test",
  "has",
]);

const COMPARISON_OPERATORS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">=", "in", "instanceof"]);

const ARRAY_MUTATING_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);

/** `equals(true)` or `equals(false)`. */
export function isBooleanMatcher(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node?.type !== "CallExpression") return false;
  const name = calleeName(node);
  if (name !== "equals") return false;
  const first = unwrap(callArguments(node)[0]);
  return first?.type === "Literal" && typeof first.value === "boolean";
}

/** `every(equals(true))`, `countWhere(equals(true), ...)`, `equals([true, ...])`, etc. */
function isBooleanArrayMatcher(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node?.type !== "CallExpression") return false;
  const name = calleeName(node);
  const args = callArguments(node);
  if ((name === "every" || name === "some" || name === "countWhere") && args.length >= 1) {
    return isBooleanMatcher(args[0]);
  }
  if (name === "equals" && args.length >= 1) {
    const first = unwrap(args[0]);
    if (first?.type !== "ArrayExpression") return false;
    const elements = Array.isArray(first.elements) ? first.elements : [];
    return (
      elements.length > 0 &&
      elements.every((el) => {
        const unwrapped = unwrap(el);
        return unwrapped?.type === "Literal" && typeof unwrapped.value === "boolean";
      })
    );
  }
  return false;
}

function isNonBooleanLiteralElement(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Literal") return typeof node.value !== "boolean";
  if (node.type === "TemplateLiteral" || node.type === "ObjectExpression" || node.type === "ArrayExpression") {
    return true;
  }
  if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const arg = unwrap(node.argument);
    return arg?.type === "Literal" && typeof arg.value === "number";
  }
  return false;
}

/**
 * An initializer that always evaluates to a boolean computed from some other value:
 * a comparison, `!x`, `Boolean(x)`, a predicate method call, or `&&` / `||` with such an operand.
 * Reading a field (`state.done`), awaiting a call, or `?? false` is not a collapse.
 */
function collapsesToBoolean(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "BinaryExpression" && typeof node.operator === "string") {
    return COMPARISON_OPERATORS.has(node.operator);
  }
  if (node.type === "UnaryExpression") return node.operator === "!";
  if (node.type === "LogicalExpression" && (node.operator === "&&" || node.operator === "||")) {
    return collapsesToBoolean(node.left) || collapsesToBoolean(node.right);
  }
  if (node.type === "ConditionalExpression") {
    const cons = unwrap(node.consequent);
    const alt = unwrap(node.alternate);
    return (
      cons?.type === "Literal" &&
      typeof cons.value === "boolean" &&
      alt?.type === "Literal" &&
      typeof alt.value === "boolean"
    );
  }
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (callee?.type === "Identifier") return callee.name === "Boolean";
    if (callee?.type === "MemberExpression") {
      const method = uncomputedMemberProperty(callee);
      return method !== undefined && BOOLEAN_PREDICATE_METHODS.has(method);
    }
  }
  return false;
}

function functionReturnsCollapsedBoolean(fn: SyntaxNode): boolean {
  if (!isFunctionNode(fn) || !syntaxNode(fn.body)) return false;
  if (fn.body.type !== "BlockStatement") return collapsesToBoolean(fn.body);
  const stmts = nodesOf(fn.body.body);
  if (stmts.length === 1 && stmts[0]?.type === "ReturnStatement") {
    return collapsesToBoolean(stmts[0].argument);
  }
  return false;
}

function isCollapsedBooleanElement(
  raw: unknown,
  scope: Scope | undefined,
  seen: ReadonlySet<Binding> = new Set(),
): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (collapsesToBoolean(node)) return true;
  if (node.type === "Identifier" && typeof node.name === "string") {
    const binding = resolve(scope, node.name);
    if (binding?.init === undefined || seen.has(binding)) return false;
    if (isFunctionNode(binding.init)) return false;
    return isCollapsedBooleanElement(binding.init, binding.scope, new Set([...seen, binding]));
  }
  if (node.type === "CallExpression") {
    const calleeId = identifierName(node.callee);
    if (calleeId !== undefined) {
      const binding = resolve(scope, calleeId);
      if (binding?.init !== undefined && isFunctionNode(binding.init)) {
        return functionReturnsCollapsedBoolean(binding.init);
      }
    }
  }
  return false;
}

function isCollapsedBooleanArray(
  arr: SyntaxNode,
  scope: Scope | undefined,
  matcherRaw?: unknown,
): { readonly collapsed: boolean; readonly count: number; readonly total: number } {
  if (arr.type !== "ArrayExpression") return { collapsed: false, count: 0, total: 0 };
  const elements = Array.isArray(arr.elements) ? arr.elements : [];
  if (elements.length === 0) return { collapsed: false, count: 0, total: 0 };

  let collapsedCount = 0;
  for (const element of elements) {
    if (!syntaxNode(element) || element.type === "SpreadElement") {
      return { collapsed: false, count: 0, total: elements.length };
    }
    if (isNonBooleanLiteralElement(element)) {
      return { collapsed: false, count: 0, total: elements.length };
    }
    if (isCollapsedBooleanElement(element, scope)) {
      collapsedCount++;
    }
  }

  const total = elements.length;
  const booleanArrayMatch = matcherRaw !== undefined && isBooleanArrayMatcher(matcherRaw);
  const collapsed =
    (total >= 2 && collapsedCount >= 2 && collapsedCount * 2 >= total) || (collapsedCount >= 1 && booleanArrayMatch);
  return { collapsed, count: collapsedCount, total };
}

interface Binding {
  readonly name: string;
  /** Only single-identifier `const` declarations keep their initializer. */
  readonly init: SyntaxNode | undefined;
  readonly typeClass: "boolean-array" | "other" | undefined;
  readonly start: number;
  readonly scope: Scope;
}

interface Scope {
  readonly parent: Scope | undefined;
  readonly bindings: Map<string, Binding>;
}

function resolve(scope: Scope | undefined, name: string): Binding | undefined {
  for (let current = scope; current !== undefined; current = current.parent) {
    const found = current.bindings.get(name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function declareName(
  scope: Scope,
  name: string,
  start: number,
  init?: SyntaxNode,
  typeClass?: "boolean-array" | "other",
): void {
  scope.bindings.set(name, { name, init, typeClass, start, scope });
}

function declareVariables(scope: Scope, decl: SyntaxNode): void {
  for (const item of nodesOf(decl.declarations)) {
    const id = unwrap(item.id);
    if (id?.type === "Identifier" && typeof id.name === "string") {
      const typeClass = classifyBooleanArrayType(id.typeAnnotation);
      declareName(scope, id.name, item.start, decl.kind === "const" ? unwrap(item.init) : undefined, typeClass);
      continue;
    }
    const names = new Set<string>();
    collectBindingNames(item.id, names);
    for (const name of names) declareName(scope, name, item.start);
  }
}

/** Declares the lexical names one statement list introduces, before any of its statements run. */
function declareStatements(scope: Scope, statements: readonly SyntaxNode[]): void {
  for (const raw of statements) {
    const stmt =
      (raw.type === "ExportNamedDeclaration" || raw.type === "ExportDefaultDeclaration") && syntaxNode(raw.declaration)
        ? raw.declaration
        : raw;
    if (stmt.type === "VariableDeclaration" && stmt.kind !== "var") {
      declareVariables(scope, stmt);
    } else if (stmt.type === "FunctionDeclaration" && syntaxNode(stmt.id)) {
      const name = identifierName(stmt.id);
      if (name !== undefined) declareName(scope, name, stmt.start, stmt);
    } else if (stmt.type === "ClassDeclaration" && syntaxNode(stmt.id)) {
      const name = identifierName(stmt.id);
      if (name !== undefined) declareName(scope, name, stmt.start);
    } else if (stmt.type === "ImportDeclaration") {
      for (const spec of nodesOf(stmt.specifiers)) {
        const name = identifierName(spec.local);
        if (name !== undefined) declareName(scope, name, spec.start);
      }
    }
  }
}

/** `var` declarations hoist to the enclosing function, across nested blocks but not nested functions. */
function declareHoistedVars(scope: Scope, root: SyntaxNode): void {
  const visit = (node: SyntaxNode): void => {
    if (node !== root && isFunctionNode(node)) return;
    if (node.type === "VariableDeclaration" && node.kind === "var") declareVariables(scope, node);
    for (const child of childNodes(node)) visit(child);
  };
  visit(root);
}

/** Top-level or local names that code may mutate as an array, so their literal no longer describes them. */
function collectMutatedArrayNames(program: SyntaxNode): ReadonlySet<string> {
  const mutated = new Set<string>();
  const visit = (node: SyntaxNode): void => {
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      if (callee?.type === "MemberExpression") {
        const method = uncomputedMemberProperty(callee);
        const target = identifierName(callee.object);
        if (method !== undefined && target !== undefined && ARRAY_MUTATING_METHODS.has(method)) mutated.add(target);
      }
    }
    if (node.type === "AssignmentExpression" || node.type === "UpdateExpression") {
      const target = unwrap(node.type === "AssignmentExpression" ? node.left : node.argument);
      if (target?.type === "MemberExpression") {
        const name = identifierName(target.object);
        if (name !== undefined) mutated.add(name);
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  return mutated;
}

/**
 * Reports `.check()` / `.require()` subjects that cannot be observations:
 * a local `const` holding a collapsed comparison matched with `equals(true/false)`,
 * or a static literal array declared in this file.
 */
export function lintObservedSubjects(input: {
  readonly program: SyntaxNode;
  readonly source: string;
  readonly line: (offset: number) => number;
  readonly emitBooleanLocal: EmitDiagnostic;
  readonly emitConstantSubject: EmitDiagnostic;
}): void {
  const mutated = collectMutatedArrayNames(input.program);

  const isStaticValue = (raw: unknown, scope: Scope | undefined, seen: ReadonlySet<Binding>): boolean => {
    const node = unwrap(raw);
    if (node === undefined) return false;
    switch (node.type) {
      case "Literal":
        return !("regex" in node && node.regex !== undefined && node.regex !== null);
      case "TemplateLiteral":
        return nodesOf(node.expressions).length === 0;
      case "UnaryExpression":
        return (node.operator === "-" || node.operator === "+") && unwrap(node.argument)?.type === "Literal";
      case "ArrayExpression":
        return isStaticArray(node, scope, seen);
      case "ObjectExpression":
        return nodesOf(node.properties).every(
          (prop) => prop.type === "Property" && prop.computed !== true && isStaticValue(prop.value, scope, seen),
        );
      default:
        return false;
    }
  };

  /** A non-empty array literal of literal values, or spreads of other such arrays. */
  const isStaticArray = (node: SyntaxNode, scope: Scope | undefined, seen: ReadonlySet<Binding>): boolean => {
    if (node.type !== "ArrayExpression") return false;
    const elements = Array.isArray(node.elements) ? node.elements : [];
    if (elements.length === 0) return false;
    return elements.every((element) => {
      if (!syntaxNode(element)) return false;
      if (element.type === "SpreadElement") return staticArrayBinding(element.argument, scope, seen) !== undefined;
      return isStaticValue(element, scope, seen);
    });
  };

  /** The module-level `const` a reference resolves to when it is an unmutated static array literal. */
  const staticArrayBinding = (
    raw: unknown,
    scope: Scope | undefined,
    seen: ReadonlySet<Binding> = new Set(),
  ): Binding | undefined => {
    const name = identifierName(raw);
    if (name === undefined || mutated.has(name)) return undefined;
    const binding = resolve(scope, name);
    // Locals inside test(t) are often stand-ins for observed data in fixtures; only module constants are expectations.
    if (binding?.init === undefined || binding.scope.parent !== undefined || seen.has(binding)) return undefined;
    return isStaticArray(binding.init, binding.scope, new Set([...seen, binding])) ? binding : undefined;
  };

  const isBooleanLiteralArray = (arr: SyntaxNode): boolean => {
    if (arr.type !== "ArrayExpression") return false;
    const elements = Array.isArray(arr.elements) ? arr.elements : [];
    return (
      elements.length > 0 &&
      elements.every((el) => {
        const unwrapped = unwrap(el);
        return unwrapped?.type === "Literal" && typeof unwrapped.value === "boolean";
      })
    );
  };

  const isBooleanArrayLike = (
    raw: unknown,
    scope: Scope | undefined,
    seen: ReadonlySet<Binding> = new Set(),
  ): boolean => {
    const node = unwrap(raw);
    if (node === undefined) return false;
    if (node.type === "ArrayExpression") {
      return isBooleanLiteralArray(node) || isCollapsedBooleanArray(node, scope).collapsed;
    }
    if (node.type === "Identifier" && typeof node.name === "string") {
      const binding = resolve(scope, node.name);
      if (binding === undefined || seen.has(binding)) return false;
      if (binding.typeClass === "boolean-array") return true;
      if (binding.typeClass === "other" || binding.init === undefined || mutated.has(node.name)) return false;
      return isBooleanArrayLike(binding.init, binding.scope, new Set([...seen, binding]));
    }
    return false;
  };

  const resolveTruthyCountTarget = (
    raw: unknown,
    scope: Scope | undefined,
    seen: ReadonlySet<Binding> = new Set(),
  ): { readonly target: TruthyFilterTarget; readonly scope: Scope | undefined } | undefined => {
    const node = unwrap(raw);
    if (node === undefined) return undefined;
    if (node.type === "Identifier" && typeof node.name === "string") {
      const binding = resolve(scope, node.name);
      if (binding?.init === undefined || seen.has(binding)) return undefined;
      return resolveTruthyCountTarget(binding.init, binding.scope, new Set([...seen, binding]));
    }
    if (node.type === "MemberExpression" && uncomputedMemberProperty(node) === "length") {
      const obj = unwrap(node.object);
      const direct = extractTruthyFilterTarget(obj);
      if (direct !== undefined) return { target: direct, scope };
      if (obj?.type === "Identifier" && typeof obj.name === "string") {
        const binding = resolve(scope, obj.name);
        if (binding?.init !== undefined && !seen.has(binding)) {
          const fromBinding = extractTruthyFilterTarget(binding.init);
          if (fromBinding !== undefined) return { target: fromBinding, scope: binding.scope };
        }
      }
    }
    return undefined;
  };

  const isBooleanArrayRatioExpr = (
    raw: unknown,
    scope: Scope | undefined,
    seen: ReadonlySet<Binding> = new Set(),
  ): boolean => {
    const node = unwrap(raw);
    if (node === undefined) return false;
    if (node.type === "Identifier" && typeof node.name === "string") {
      const binding = resolve(scope, node.name);
      if (binding?.init === undefined || seen.has(binding)) return false;
      return isBooleanArrayRatioExpr(binding.init, binding.scope, new Set([...seen, binding]));
    }
    if (node.type === "ConditionalExpression") {
      return (
        isBooleanArrayRatioExpr(node.consequent, scope, seen) || isBooleanArrayRatioExpr(node.alternate, scope, seen)
      );
    }
    if (node.type === "BinaryExpression" && node.operator === "/") {
      const resolved = resolveTruthyCountTarget(node.left, scope);
      if (resolved === undefined) return false;
      const denomNumber = staticNumber(node.right);
      const positiveDenom = denomNumber !== undefined && denomNumber > 0;
      if (resolved.target.kind === "array") {
        return positiveDenom && isBooleanArrayLike(resolved.target.node, resolved.scope);
      }
      const matchesDenom = isLengthOfIdentifier(node.right, resolved.target.name) || positiveDenom;
      if (!matchesDenom) return false;
      return isBooleanArrayLike({ type: "Identifier", name: resolved.target.name, start: 0, end: 0 }, resolved.scope);
    }
    return false;
  };

  const checkCall = (node: SyntaxNode, scope: Scope): void => {
    const callee = unwrap(node.callee);
    if (callee?.type !== "MemberExpression") return;
    const method = uncomputedMemberProperty(callee);
    if (method === "score") {
      const args = callArguments(node);
      if (args.length < 2) return;
      const opts = unwrap(args[1]);
      if (opts?.type !== "ObjectExpression" || objectProperty(opts, "weight") === undefined) return;
      if (isBooleanArrayRatioExpr(args[0], scope)) {
        input.emitBooleanLocal(
          node.start,
          "t.score() folds a boolean array into a ratio via .filter(Boolean).length / length, hiding which invariants failed and their observed values.",
          "Split each independent invariant into its own .check(actualValue, matcher).score(...) call so failure reports show which invariant failed and its actual observed value.",
        );
      }
      return;
    }
    if (method !== "check" && method !== "require") return;
    const args = callArguments(node);
    if (args.length < 2) return;
    const subject = unwrap(args[0]);
    if (subject === undefined) return;

    // taste/boolean-collapsed-check: const flag = a === b; t.check(flag, equals(true))
    if (subject.type === "Identifier" && typeof subject.name === "string" && isBooleanMatcher(args[1])) {
      const binding = resolve(scope, subject.name);
      if (binding?.init !== undefined && !isFunctionNode(binding.init) && collapsesToBoolean(binding.init)) {
        input.emitBooleanLocal(
          node.start,
          `.${method}(${subject.name}, ...) matches local "${subject.name}" (line ${input.line(binding.start)}), which collapses a comparison or predicate into a boolean, against equals(true/false).`,
          `Pass the value behind "${subject.name}" to a structured matcher (such as equals(), greaterThan(), includes(), some(), or countWhere()) so mismatch diagnostics show the actual observed value.`,
        );
        return;
      }
    }

    // taste/boolean-collapsed-check: t.check([a === b, c.includes("x")], processRatio / every(equals(true)))
    if (subject.type === "ArrayExpression") {
      const arrResult = isCollapsedBooleanArray(subject, scope, args[1]);
      if (arrResult.collapsed) {
        input.emitBooleanLocal(
          node.start,
          `.${method}([...], ...) collapses ${arrResult.total} checks into a boolean array instead of asserting each observed value directly.`,
          "Split each independent invariant into its own .check(actualValue, matcher) with its own .score() or .gate() so failure reports show which invariant failed and its actual observed value.",
        );
        return;
      }
    } else if (subject.type === "Identifier" && typeof subject.name === "string" && !mutated.has(subject.name)) {
      const binding = resolve(scope, subject.name);
      if (binding?.init?.type === "ArrayExpression") {
        const arrResult = isCollapsedBooleanArray(binding.init, binding.scope, args[1]);
        if (arrResult.collapsed) {
          input.emitBooleanLocal(
            node.start,
            `.${method}(${subject.name}, ...) passes local "${subject.name}" (line ${input.line(binding.start)}), which collapses ${arrResult.total} checks into a boolean array.`,
            `Split the invariants inside "${subject.name}" into separate .check(actualValue, matcher) calls so failure reports show which invariant failed and its actual observed value.`,
          );
          return;
        }
      }
    }

    // taste/constant-subject: t.check(EXPECTED, countWhere(...)) / t.check([...EXPECTED], ...)
    if (unwrap(args[1])?.type !== "CallExpression") return;
    const binding = staticArrayBinding(subject, scope);
    // `[...EXPECTED]` copies a module constant; a bare inline literal is left alone like a local stand-in.
    const spreadCopy =
      subject.type === "ArrayExpression" &&
      nodesOf(subject.elements).some((element) => element.type === "SpreadElement") &&
      isStaticArray(subject, scope, new Set());
    if (binding === undefined && !spreadCopy) return;
    const raw = input.source.slice(subject.start, subject.end).replace(/\s+/gu, " ").trim();
    const shown = raw.length > 60 ? `${raw.slice(0, 57)}...` : raw;
    input.emitConstantSubject(
      node.start,
      binding !== undefined
        ? `.${method}() subject "${shown}" is a static array literal declared on line ${input.line(binding.start)}, so the check inspects the expected list instead of an observation.`
        : `.${method}() subject "${shown}" is a static array literal, so the check inspects the expected list instead of an observation.`,
      "Pass the observed collection (tool calls, files, reply items) as the subject and put the expected values in the matcher, such as some(equals(...)) or countWhere(...), so failure reports show what was actually observed.",
    );
  };

  const visit = (node: SyntaxNode, scope: Scope): void => {
    if (isFunctionNode(node)) {
      const fnScope: Scope = { parent: scope, bindings: new Map() };
      if (node.type === "FunctionExpression" && syntaxNode(node.id)) {
        const name = identifierName(node.id);
        if (name !== undefined) declareName(fnScope, name, node.start);
      }
      for (const param of nodesOf(node.params)) {
        const target = param.type === "TSParameterProperty" ? param.parameter : param;
        const unwrapped = unwrap(target);
        if (unwrapped?.type === "Identifier" && typeof unwrapped.name === "string") {
          declareName(
            fnScope,
            unwrapped.name,
            param.start,
            undefined,
            classifyBooleanArrayType(unwrapped.typeAnnotation),
          );
          continue;
        }
        const names = new Set<string>();
        collectBindingNames(target, names);
        for (const name of names) declareName(fnScope, name, param.start);
      }
      if (syntaxNode(node.body)) {
        declareHoistedVars(fnScope, node.body);
        for (const param of nodesOf(node.params)) visit(param, fnScope);
        visit(node.body, fnScope);
      }
      return;
    }

    if (node.type === "BlockStatement" || node.type === "StaticBlock") {
      const blockScope: Scope = { parent: scope, bindings: new Map() };
      const statements = nodesOf(node.body);
      declareStatements(blockScope, statements);
      for (const stmt of statements) visit(stmt, blockScope);
      return;
    }

    if (node.type === "SwitchStatement") {
      if (syntaxNode(node.discriminant)) visit(node.discriminant, scope);
      const caseScope: Scope = { parent: scope, bindings: new Map() };
      const cases = nodesOf(node.cases);
      declareStatements(
        caseScope,
        cases.flatMap((item) => nodesOf(item.consequent)),
      );
      for (const item of cases) visit(item, caseScope);
      return;
    }

    if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
      const loopScope: Scope = { parent: scope, bindings: new Map() };
      const head = node.type === "ForStatement" ? node.init : node.left;
      if (syntaxNode(head) && head.type === "VariableDeclaration" && head.kind !== "var") {
        declareVariables(loopScope, head);
      }
      for (const child of childNodes(node)) visit(child, loopScope);
      return;
    }

    if (node.type === "CatchClause") {
      const catchScope: Scope = { parent: scope, bindings: new Map() };
      const names = new Set<string>();
      collectBindingNames(node.param, names);
      for (const name of names) declareName(catchScope, name, node.start);
      for (const child of childNodes(node)) visit(child, catchScope);
      return;
    }

    if (node.type === "CallExpression") checkCall(node, scope);
    for (const child of childNodes(node)) visit(child, scope);
  };

  const programScope: Scope = { parent: undefined, bindings: new Map() };
  const statements = nodesOf(input.program.body);
  declareHoistedVars(programScope, input.program);
  declareStatements(programScope, statements);
  for (const stmt of statements) visit(stmt, programScope);
}

function unwrapTypeNode(raw: unknown): SyntaxNode | undefined {
  let current = syntaxNode(raw) ? raw : undefined;
  while (current !== undefined) {
    if (
      current.type === "TSTypeAnnotation" ||
      current.type === "TSParenthesizedType" ||
      (current.type === "TSTypeOperator" && current.operator === "readonly")
    ) {
      current = syntaxNode(current.typeAnnotation) ? current.typeAnnotation : undefined;
      continue;
    }
    return current;
  }
  return undefined;
}

function classifyBooleanArrayType(raw: unknown): "boolean-array" | "other" | undefined {
  const node = unwrapTypeNode(raw);
  if (node === undefined) return undefined;
  if (node.type === "TSArrayType") {
    return unwrapTypeNode(node.elementType)?.type === "TSBooleanKeyword" ? "boolean-array" : "other";
  }
  if (node.type === "TSTypeReference") {
    const name = identifierName(node.typeName);
    if (name === "Array" || name === "ReadonlyArray") {
      const typeArgs = syntaxNode(node.typeArguments) ? nodesOf(node.typeArguments.params) : [];
      if (typeArgs.length === 1) {
        return unwrapTypeNode(typeArgs[0])?.type === "TSBooleanKeyword" ? "boolean-array" : "other";
      }
    }
  }
  return "other";
}

function isTruthinessFilterCallback(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Identifier" && node.name === "Boolean") return true;
  if (!isFunctionNode(node) || !syntaxNode(node.body)) return false;
  const params = nodesOf(node.params);
  if (params.length !== 1) return false;
  const paramName = identifierName(params[0]);
  if (paramName === undefined) return false;

  let expr: SyntaxNode | undefined;
  if (node.body.type === "BlockStatement") {
    const stmts = nodesOf(node.body.body);
    if (stmts.length !== 1 || stmts[0]?.type !== "ReturnStatement") return false;
    expr = unwrap(stmts[0].argument);
  } else {
    expr = unwrap(node.body);
  }
  if (expr === undefined) return false;

  if (expr.type === "Identifier" && expr.name === paramName) return true;
  if (expr.type === "CallExpression" && calleeName(expr) === "Boolean") {
    const args = callArguments(expr);
    return args.length === 1 && identifierName(args[0]) === paramName;
  }
  if (expr.type === "UnaryExpression" && expr.operator === "!") {
    const inner = unwrap(expr.argument);
    return inner?.type === "UnaryExpression" && inner.operator === "!" && identifierName(inner.argument) === paramName;
  }
  if (expr.type === "BinaryExpression" && (expr.operator === "===" || expr.operator === "==")) {
    const left = unwrap(expr.left);
    const right = unwrap(expr.right);
    const leftIsParam = identifierName(left) === paramName;
    const rightIsParam = identifierName(right) === paramName;
    const leftIsTrue = left?.type === "Literal" && left.value === true;
    const rightIsTrue = right?.type === "Literal" && right.value === true;
    return (leftIsParam && rightIsTrue) || (rightIsParam && leftIsTrue);
  }
  return false;
}

type TruthyFilterTarget =
  | { readonly kind: "ident"; readonly name: string }
  | { readonly kind: "array"; readonly node: SyntaxNode };

function extractTruthyFilterTarget(raw: unknown): TruthyFilterTarget | undefined {
  const call = unwrap(raw);
  if (call?.type !== "CallExpression") return undefined;
  const callee = unwrap(call.callee);
  if (callee?.type !== "MemberExpression" || uncomputedMemberProperty(callee) !== "filter") return undefined;
  const args = callArguments(call);
  if (args.length < 1 || !isTruthinessFilterCallback(args[0])) return undefined;
  const receiver = unwrap(callee.object);
  if (receiver === undefined) return undefined;
  if (receiver.type === "Identifier" && typeof receiver.name === "string") {
    return { kind: "ident", name: receiver.name };
  }
  if (receiver.type === "ArrayExpression") {
    return { kind: "array", node: receiver };
  }
  return undefined;
}

function isLengthOfIdentifier(raw: unknown, name: string): boolean {
  const node = unwrap(raw);
  return (
    node?.type === "MemberExpression" &&
    uncomputedMemberProperty(node) === "length" &&
    identifierName(node.object) === name
  );
}

/**
 * Reports `defineScoreMatch({ score(value) { ... } })` implementations that fold a boolean array
 * (either a `boolean[]` parameter or a local array of collapsed boolean checks) into a ratio via
 * `.filter(Boolean).length / length`.
 */
export function lintScoreMatchBooleanArrayCollapse(input: {
  readonly program: SyntaxNode;
  readonly source: string;
  readonly suppressions: SuppressionIndex;
  readonly emit: EmitDiagnostic;
}): void {
  const checkDefineScoreMatch = (callNode: SyntaxNode): void => {
    const config = unwrap(callArguments(callNode)[0]);
    if (config?.type !== "ObjectExpression") return;
    const scoreProp = objectProperty(config, "score");
    if (scoreProp === undefined) return;
    const scoreFn = unwrap(scoreProp.value);
    if (scoreFn === undefined || !isFunctionNode(scoreFn) || !syntaxNode(scoreFn.body)) return;

    const firstParam = nodesOf(scoreFn.params)[0];
    const paramName = identifierName(firstParam);

    const callTypeParams = syntaxNode(callNode.typeArguments) ? nodesOf(callNode.typeArguments.params) : [];
    const callTypeClass = callTypeParams.length >= 1 ? classifyBooleanArrayType(callTypeParams[0]) : undefined;
    const paramTypeClass = firstParam !== undefined ? classifyBooleanArrayType(firstParam.typeAnnotation) : undefined;
    const paramAllowsBooleanArrayFold =
      callTypeClass === "boolean-array" ||
      paramTypeClass === "boolean-array" ||
      (callTypeClass === undefined && paramTypeClass === undefined);

    const collapsedArrays = new Set<string>();
    const truthyFilteredFrom = new Map<string, string>();
    const truthyCountFrom = new Map<string, string>();
    let reported = false;

    const resolveCountTarget = (raw: unknown): TruthyFilterTarget | undefined => {
      const node = unwrap(raw);
      if (node === undefined) return undefined;
      if (node.type === "Identifier" && typeof node.name === "string") {
        const fromVar = truthyCountFrom.get(node.name);
        return fromVar !== undefined ? { kind: "ident", name: fromVar } : undefined;
      }
      if (node.type === "MemberExpression" && uncomputedMemberProperty(node) === "length") {
        const obj = unwrap(node.object);
        if (obj?.type === "Identifier" && typeof obj.name === "string") {
          const fromFiltered = truthyFilteredFrom.get(obj.name);
          if (fromFiltered !== undefined) return { kind: "ident", name: fromFiltered };
        }
        return extractTruthyFilterTarget(obj);
      }
      return undefined;
    };

    const scanScoreBody = (node: SyntaxNode, scope: Scope): void => {
      if (reported) return;
      if (node !== scoreFn && isFunctionNode(node)) return;

      if (node.type === "BlockStatement") {
        const blockScope: Scope = { parent: scope, bindings: new Map() };
        const stmts = nodesOf(node.body);
        declareStatements(blockScope, stmts);
        for (const stmt of stmts) {
          if (stmt.type === "VariableDeclaration" && stmt.kind === "const") {
            for (const item of nodesOf(stmt.declarations)) {
              const name = identifierName(item.id);
              const init = unwrap(item.init);
              if (name === undefined || init === undefined) continue;
              if (init.type === "ArrayExpression" && isCollapsedBooleanArray(init, blockScope).collapsed) {
                collapsedArrays.add(name);
              }
              const filterTarget = extractTruthyFilterTarget(init);
              if (filterTarget?.kind === "ident") {
                truthyFilteredFrom.set(name, filterTarget.name);
              }
              const countTarget = resolveCountTarget(init);
              if (countTarget?.kind === "ident") {
                truthyCountFrom.set(name, countTarget.name);
              }
            }
          }
          scanScoreBody(stmt, blockScope);
        }
        return;
      }

      if (node.type === "BinaryExpression" && node.operator === "/") {
        const target = resolveCountTarget(node.left);
        if (target !== undefined) {
          const positiveDenom = (() => {
            const n = staticNumber(node.right);
            return n !== undefined && n > 0;
          })();
          let isParamFold = false;
          let isLocalArrayFold = false;

          if (target.kind === "ident") {
            const matchesDenom =
              isLengthOfIdentifier(node.right, target.name) || (collapsedArrays.has(target.name) && positiveDenom);
            if (matchesDenom) {
              if (paramName !== undefined && target.name === paramName && paramAllowsBooleanArrayFold) {
                isParamFold = true;
              } else if (collapsedArrays.has(target.name)) {
                isLocalArrayFold = true;
              }
            }
          } else if (
            target.kind === "array" &&
            positiveDenom &&
            isCollapsedBooleanArray(target.node, scope).collapsed
          ) {
            isLocalArrayFold = true;
          }

          if (isParamFold || isLocalArrayFold) {
            reported = true;
            const callLine = sourcePosition(input.source, callNode.start).line;
            const scoreLine = sourcePosition(input.source, scoreProp.start).line;
            if (
              !isSuppressed(input.suppressions, callLine, "taste/boolean-collapsed-check") &&
              !isSuppressed(input.suppressions, scoreLine, "taste/boolean-collapsed-check")
            ) {
              input.emit(
                node.start,
                isParamFold
                  ? "defineScoreMatch() folds a boolean array into a ratio via .filter(Boolean).length / length, hiding which invariants failed and their observed values."
                  : "defineScoreMatch() packs multiple boolean checks into an array and folds them into a ratio, hiding which invariants failed and their observed values.",
                "Replace the boolean-array ratio matcher with separate .check(actualValue, matcher).score(...) assertions for each independent invariant.",
              );
            }
            return;
          }
        }
      }

      for (const child of childNodes(node)) scanScoreBody(child, scope);
    };

    const fnScope: Scope = { parent: undefined, bindings: new Map() };
    scanScoreBody(scoreFn.body, fnScope);
  };

  walkSyntax(input.program, (node) => {
    if (node.type === "CallExpression" && calleeName(node) === "defineScoreMatch") {
      checkDefineScoreMatch(node);
    }
  });
}
