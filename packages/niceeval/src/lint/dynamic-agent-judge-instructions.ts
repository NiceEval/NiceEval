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
  uncomputedMemberProperty,
  unwrap,
  type ImportedBinding,
} from "./ast-utils.ts";
import { isFunctionNode, type EmitDiagnostic } from "./eval-body.ts";
import { isSuppressed, type SuppressionIndex } from "./suppressions.ts";

const EVAL_DEFINITION_CALLEES = new Set(["defineEval", "defineScoreEval"]);

const NON_JUDGE_CALLEES = new Set([
  "defineJudgeAgent",
  "defineUser",
  "defineEval",
  "defineScoreEval",
  "defineExperiment",
  "defineAdapter",
  "definePlugin",
  "sandboxLayer",
  "defineScoreMatch",
  "defineContextMatch",
  "defineJudge",
  "defineGrade",
]);

const TARGET_PRODUCER_METHODS = new Set(["send", "session", "newSession", "continue", "respond", "record"]);

type LocalBindingKind = "static" | "dynamic" | "judge-agent";

interface LocalBinding {
  readonly kind: LocalBindingKind;
  readonly init: SyntaxNode | undefined;
}

interface LexicalScope {
  readonly parent: LexicalScope | undefined;
  readonly bindings: Map<string, LocalBinding>;
}

function resolveScope(scope: LexicalScope | undefined, name: string): LocalBinding | undefined {
  for (let current = scope; current !== undefined; current = current.parent) {
    const found = current.bindings.get(name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function isEvalTestProperty(prop: SyntaxNode): boolean {
  if (prop.type !== "Property" || prop.computed === true) return false;
  const key = prop.key;
  if (!syntaxNode(key)) return false;
  if (key.type === "Identifier" && key.name === "test") return true;
  return key.type === "Literal" && key.value === "test";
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

function collectStaticTopLevelConsts(
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
  importedNames: ReadonlySet<string>,
): ReadonlySet<string> {
  const staticNames = new Set<string>(importedNames);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, init] of topLevelConsts) {
      if (staticNames.has(name)) continue;
      if (isStaticInstructionExpr(init, undefined, staticNames) || isStaticArrayLiteral(init, undefined, staticNames)) {
        staticNames.add(name);
        changed = true;
      }
    }
  }
  return staticNames;
}

function collectReassignedNames(root: SyntaxNode): ReadonlySet<string> {
  const reassigned = new Set<string>();
  walkSyntax(root, (node) => {
    if (node.type === "AssignmentExpression") {
      const name = identifierName(node.left);
      if (name !== undefined) reassigned.add(name);
    } else if (node.type === "UpdateExpression") {
      const name = identifierName(node.argument);
      if (name !== undefined) reassigned.add(name);
    }
  });
  return reassigned;
}

function isTargetProducerCall(raw: unknown): boolean {
  const unwrapped = unwrap(raw);
  const expr = unwrapped?.type === "AwaitExpression" ? unwrap(unwrapped.argument) : unwrapped;
  if (expr?.type !== "CallExpression") return false;
  const callee = unwrap(expr.callee);
  if (callee?.type !== "MemberExpression") return false;
  const method = uncomputedMemberProperty(callee);
  return method !== undefined && TARGET_PRODUCER_METHODS.has(method);
}

function collectTestCallHints(
  testFn: SyntaxNode,
  contextParam: string | undefined,
): {
  readonly judgeMethodReceivers: ReadonlySet<string>;
  readonly targetVars: ReadonlySet<string>;
  readonly directChainedCalls: ReadonlySet<SyntaxNode>;
} {
  const judgeMethodReceivers = new Set<string>();
  const targetVars = new Set<string>(["t", "turn", "session"]);
  if (contextParam !== undefined) targetVars.add(contextParam);
  const directChainedCalls = new Set<SyntaxNode>();

  walkSyntax(testFn, (node) => {
    if (node.type === "VariableDeclarator") {
      const name = identifierName(node.id);
      if (name !== undefined && isTargetProducerCall(node.init)) {
        targetVars.add(name);
      }
    }
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      if (callee?.type === "MemberExpression") {
        const method = uncomputedMemberProperty(callee);
        if (method === "judge" || method === "grade") {
          const obj = unwrap(callee.object);
          const objId = identifierName(obj);
          if (objId !== undefined) judgeMethodReceivers.add(objId);
          if (obj?.type === "CallExpression") directChainedCalls.add(obj);
        }
      }
    }
  });

  return { judgeMethodReceivers, targetVars, directChainedCalls };
}

function isStaticInstructionExpr(
  raw: unknown,
  scope: LexicalScope | undefined,
  staticAllowedNames: ReadonlySet<string>,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "Literal") return true;
  if (node.type === "Identifier" && typeof node.name === "string") {
    const local = resolveScope(scope, node.name);
    if (local !== undefined) return local.kind === "static";
    return staticAllowedNames.has(node.name);
  }
  if (node.type === "TemplateLiteral") {
    return nodesOf(node.expressions).every((expr) => isStaticInstructionExpr(expr, scope, staticAllowedNames, seen));
  }
  if (node.type === "UnaryExpression" && (node.operator === "+" || node.operator === "-")) {
    return isStaticInstructionExpr(node.argument, scope, staticAllowedNames, seen);
  }
  if (
    node.type === "BinaryExpression" &&
    (node.operator === "+" || node.operator === "-" || node.operator === "*" || node.operator === "/")
  ) {
    return (
      isStaticInstructionExpr(node.left, scope, staticAllowedNames, seen) &&
      isStaticInstructionExpr(node.right, scope, staticAllowedNames, seen)
    );
  }
  if (node.type === "MemberExpression") {
    if (!isStaticInstructionExpr(node.object, scope, staticAllowedNames, seen)) return false;
    return node.computed !== true || isStaticInstructionExpr(node.property, scope, staticAllowedNames, seen);
  }
  if (node.type === "ConditionalExpression") {
    return (
      isStaticInstructionExpr(node.test, scope, staticAllowedNames, seen) &&
      isStaticInstructionExpr(node.consequent, scope, staticAllowedNames, seen) &&
      isStaticInstructionExpr(node.alternate, scope, staticAllowedNames, seen)
    );
  }
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (callee?.type === "MemberExpression" && uncomputedMemberProperty(callee) === "join") {
      const args = callArguments(node);
      if (args.length > 1) return false;
      if (args.length === 1 && !isStaticInstructionExpr(args[0], scope, staticAllowedNames, seen)) {
        return false;
      }
      const receiver = unwrap(callee.object);
      if (receiver?.type === "ArrayExpression") {
        const elements = Array.isArray(receiver.elements) ? receiver.elements : [];
        return elements.every(
          (el) =>
            syntaxNode(el) &&
            el.type !== "SpreadElement" &&
            isStaticInstructionExpr(el, scope, staticAllowedNames, seen),
        );
      }
      if (receiver?.type === "Identifier" && typeof receiver.name === "string" && !seen.has(receiver.name)) {
        const local = resolveScope(scope, receiver.name);
        if (local !== undefined) return local.kind === "static";
        return staticAllowedNames.has(receiver.name);
      }
    }
  }
  return false;
}

function isStaticArrayLiteral(
  raw: unknown,
  scope: LexicalScope | undefined,
  staticAllowedNames: ReadonlySet<string>,
): boolean {
  const node = unwrap(raw);
  if (node?.type !== "ArrayExpression") return false;
  const elements = Array.isArray(node.elements) ? node.elements : [];
  return elements.every(
    (el) => syntaxNode(el) && el.type !== "SpreadElement" && isStaticInstructionExpr(el, scope, staticAllowedNames),
  );
}

/**
 * Flags:
 * 1. `defineJudgeAgent(...)` calls whose `instructions` interpolate or compute dynamic values;
 * 2. Agent Judge session calls `reviewer(target, { instructions: ... })` inside `test(t)`,
 *    since `options.instructions` is not supported and fails at runtime.
 */
export function lintDynamicAgentJudgeInstructions(input: {
  readonly program: SyntaxNode;
  readonly source: string;
  readonly suppressions: SuppressionIndex;
  readonly topLevelConsts: ReadonlyMap<string, SyntaxNode>;
  readonly imports: ReadonlyMap<string, ImportedBinding>;
  readonly emit: EmitDiagnostic;
}): void {
  const localJudgeAgents = collectLocalJudgeAgents(input.program);
  const importedNames = new Set<string>(input.imports.keys());
  const staticTopLevelNames = collectStaticTopLevelConsts(input.topLevelConsts, importedNames);
  const topLevelReassigned = collectReassignedNames(input.program);

  const checkDefineJudgeAgentCall = (
    callNode: SyntaxNode,
    scope: LexicalScope | undefined,
    staticAllowedNames: ReadonlySet<string>,
  ): void => {
    if (calleeName(callNode) !== "defineJudgeAgent") return;
    const args = callArguments(callNode);
    if (args.length < 1) return;

    const firstArg = unwrap(args[0]);
    if (firstArg === undefined) return;

    let instructionExpr: SyntaxNode | undefined;
    let reportOffset = firstArg.start;

    if (firstArg.type === "ObjectExpression") {
      const instructionsProp = objectProperty(firstArg, "instructions");
      if (instructionsProp === undefined || !syntaxNode(instructionsProp.value)) return;
      instructionExpr = instructionsProp.value;
      reportOffset = instructionsProp.start;
    } else if (firstArg.type === "Identifier" && typeof firstArg.name === "string") {
      const localInit = resolveScope(scope, firstArg.name)?.init ?? input.topLevelConsts.get(firstArg.name);
      if (localInit?.type === "ObjectExpression") {
        const instructionsProp = objectProperty(localInit, "instructions");
        if (instructionsProp === undefined || !syntaxNode(instructionsProp.value)) return;
        instructionExpr = instructionsProp.value;
        reportOffset = callNode.start;
      } else {
        instructionExpr = firstArg;
        reportOffset = firstArg.start;
      }
    } else {
      instructionExpr = firstArg;
      reportOffset = firstArg.start;
    }

    if (isStaticInstructionExpr(instructionExpr, scope, staticAllowedNames)) return;

    const callLine = sourcePosition(input.source, callNode.start).line;
    if (isSuppressed(input.suppressions, callLine, "taste/dynamic-agent-judge-instructions")) return;

    input.emit(
      reportOffset,
      "defineJudgeAgent() instructions interpolate or compute dynamic values.",
      "Keep defineJudgeAgent() instructions static and pass runtime values via reviewer(target, { context }) to avoid injecting untrusted data into the judge system prompt.",
    );
  };

  const inspectTestFn = (testFn: SyntaxNode, outerStaticNames: ReadonlySet<string>): void => {
    const params = nodesOf(testFn.params);
    const contextParam = identifierName(params[0]);
    const rowParam = identifierName(params[1]);
    const staticAllowedNames = new Set<string>(outerStaticNames);
    if (rowParam !== undefined) staticAllowedNames.add(rowParam);

    const reassigned = collectReassignedNames(testFn);
    const { judgeMethodReceivers, targetVars, directChainedCalls } = collectTestCallHints(testFn, contextParam);

    const declareVarInScope = (
      scope: LexicalScope,
      kind: string | undefined,
      decl: SyntaxNode,
      allowStatic: boolean,
    ): void => {
      const id = unwrap(decl.id);
      if (id?.type === "Identifier" && typeof id.name === "string") {
        const init = unwrap(decl.init);
        if (kind === "const" && !reassigned.has(id.name) && init !== undefined) {
          if (init.type === "CallExpression" && calleeName(init) === "defineJudgeAgent") {
            scope.bindings.set(id.name, { kind: "judge-agent", init });
            return;
          }
          if (
            allowStatic &&
            (isStaticInstructionExpr(init, scope, staticAllowedNames) ||
              isStaticArrayLiteral(init, scope, staticAllowedNames))
          ) {
            scope.bindings.set(id.name, { kind: "static", init });
            return;
          }
          scope.bindings.set(id.name, { kind: "dynamic", init });
          return;
        }
        scope.bindings.set(id.name, { kind: "dynamic", init: undefined });
        return;
      }
      const names = new Set<string>();
      collectBindingNames(decl.id, names);
      for (const name of names) scope.bindings.set(name, { kind: "dynamic", init: undefined });
    };

    const checkSessionCall = (callNode: SyntaxNode, scope: LexicalScope, assignedToVar: string | undefined): void => {
      if (calleeName(callNode) === "defineJudgeAgent") {
        checkDefineJudgeAgentCall(callNode, scope, staticAllowedNames);
        return;
      }
      const args = callArguments(callNode);
      if (args.length < 2) return;

      const callee = unwrap(callNode.callee);
      if (callee === undefined) return;

      let calleeId: string | undefined;
      let displayCallee: string | undefined;
      if (callee.type === "Identifier" && typeof callee.name === "string") {
        if (NON_JUDGE_CALLEES.has(callee.name)) return;
        calleeId = callee.name;
        displayCallee = callee.name;
      } else if (callee.type === "MemberExpression") {
        const objId = identifierName(callee.object);
        const prop = uncomputedMemberProperty(callee);
        if (prop === undefined || (objId !== undefined && targetVars.has(objId))) return;
        if (NON_JUDGE_CALLEES.has(prop)) return;
        displayCallee = prop;
      } else {
        return;
      }

      let optionsNode = unwrap(args[1]);
      let inlineOptions = true;
      if (optionsNode?.type === "Identifier" && typeof optionsNode.name === "string") {
        const resolved = resolveScope(scope, optionsNode.name);
        if (resolved?.init?.type === "ObjectExpression") {
          optionsNode = resolved.init;
          inlineOptions = false;
        }
      }
      if (optionsNode?.type !== "ObjectExpression") return;

      const instructionsProp = objectProperty(optionsNode, "instructions");
      if (instructionsProp === undefined || !syntaxNode(instructionsProp.value)) return;

      const isKnownLocalJudge =
        calleeId !== undefined &&
        (localJudgeAgents.has(calleeId) || resolveScope(scope, calleeId)?.kind === "judge-agent");
      const isJudgeReceiver =
        (assignedToVar !== undefined && judgeMethodReceivers.has(assignedToVar)) || directChainedCalls.has(callNode);
      const isReviewerNamed = displayCallee !== undefined && /reviewer|judge/iu.test(displayCallee);
      const firstArgId = identifierName(args[0]);
      const hasEvalTarget = firstArgId !== undefined && targetVars.has(firstArgId);

      if (!isKnownLocalJudge && !isJudgeReceiver && !isReviewerNamed && !hasEvalTarget) return;

      const callLine = sourcePosition(input.source, callNode.start).line;
      if (isSuppressed(input.suppressions, callLine, "taste/dynamic-agent-judge-instructions")) return;

      const reportOffset = inlineOptions ? instructionsProp.start : callNode.start;
      input.emit(
        reportOffset,
        "JudgeAgent options.instructions is not supported on reviewer(...) calls and fails at runtime.",
        "Remove instructions from reviewer(...); pass static instructions to defineJudgeAgent() and dynamic values via options.context.",
      );
    };

    const visit = (node: SyntaxNode, scope: LexicalScope): void => {
      if (node !== testFn && isFunctionNode(node)) {
        const fnScope: LexicalScope = { parent: scope, bindings: new Map() };
        if (node.type === "FunctionExpression" && syntaxNode(node.id)) {
          const name = identifierName(node.id);
          if (name !== undefined) fnScope.bindings.set(name, { kind: "dynamic", init: undefined });
        }
        for (const param of nodesOf(node.params)) {
          const names = new Set<string>();
          collectBindingNames(param.type === "TSParameterProperty" ? param.parameter : param, names);
          for (const name of names) fnScope.bindings.set(name, { kind: "dynamic", init: undefined });
        }
        if (syntaxNode(node.body)) visit(node.body, fnScope);
        return;
      }

      if (node.type === "BlockStatement" || node.type === "StaticBlock") {
        const blockScope: LexicalScope = { parent: scope, bindings: new Map() };
        for (const stmt of nodesOf(node.body)) {
          if (stmt.type === "VariableDeclaration") {
            const kind = typeof stmt.kind === "string" ? stmt.kind : undefined;
            for (const item of nodesOf(stmt.declarations)) {
              const assignedName = identifierName(item.id);
              const init = unwrap(item.init);
              if (init?.type === "CallExpression") {
                checkSessionCall(init, blockScope, assignedName);
                for (const child of childNodes(init)) visit(child, blockScope);
              } else if (init !== undefined) {
                visit(init, blockScope);
              }
              declareVarInScope(blockScope, kind, item, true);
            }
            continue;
          }
          if ((stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") && syntaxNode(stmt.id)) {
            const name = identifierName(stmt.id);
            if (name !== undefined) blockScope.bindings.set(name, { kind: "dynamic", init: undefined });
          }
          visit(stmt, blockScope);
        }
        return;
      }

      if (node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
        const loopScope: LexicalScope = { parent: scope, bindings: new Map() };
        const head = node.type === "ForStatement" ? node.init : node.left;
        if (syntaxNode(head) && head.type === "VariableDeclaration") {
          for (const item of nodesOf(head.declarations)) declareVarInScope(loopScope, "let", item, false);
        }
        for (const child of childNodes(node)) visit(child, loopScope);
        return;
      }

      if (node.type === "CatchClause") {
        const catchScope: LexicalScope = { parent: scope, bindings: new Map() };
        const names = new Set<string>();
        collectBindingNames(node.param, names);
        for (const name of names) catchScope.bindings.set(name, { kind: "dynamic", init: undefined });
        for (const child of childNodes(node)) visit(child, catchScope);
        return;
      }

      if (node.type === "CallExpression") {
        checkSessionCall(node, scope, undefined);
      }

      for (const child of childNodes(node)) visit(child, scope);
    };

    const rootScope: LexicalScope = { parent: undefined, bindings: new Map() };
    for (const param of params) {
      const names = new Set<string>();
      collectBindingNames(param.type === "TSParameterProperty" ? param.parameter : param, names);
      for (const name of names) {
        if (name === rowParam) continue;
        rootScope.bindings.set(name, { kind: "dynamic", init: undefined });
      }
    }
    if (syntaxNode(testFn.body)) visit(testFn.body, rootScope);
  };

  const walkOuter = (node: SyntaxNode, outerStaticNames: ReadonlySet<string>, scope: LexicalScope): void => {
    if (isFunctionNode(node)) {
      const fnScope: LexicalScope = { parent: scope, bindings: new Map() };
      if ((node.type === "FunctionDeclaration" || node.type === "FunctionExpression") && syntaxNode(node.id)) {
        const name = identifierName(node.id);
        if (name !== undefined) fnScope.bindings.set(name, { kind: "dynamic", init: undefined });
      }
      for (const param of nodesOf(node.params)) {
        const names = new Set<string>();
        collectBindingNames(param.type === "TSParameterProperty" ? param.parameter : param, names);
        for (const name of names) fnScope.bindings.set(name, { kind: "dynamic", init: undefined });
      }
      if (syntaxNode(node.body)) walkOuter(node.body, outerStaticNames, fnScope);
      return;
    }

    if (node.type === "BlockStatement" || node.type === "StaticBlock") {
      const blockScope: LexicalScope = { parent: scope, bindings: new Map() };
      for (const stmt of nodesOf(node.body)) {
        if (stmt.type === "VariableDeclaration") {
          const kind = typeof stmt.kind === "string" ? stmt.kind : undefined;
          for (const item of nodesOf(stmt.declarations)) {
            const init = unwrap(item.init);
            if (init !== undefined) walkOuter(init, outerStaticNames, blockScope);
            const id = unwrap(item.id);
            if (id?.type === "Identifier" && typeof id.name === "string") {
              const isStatic =
                kind === "const" &&
                !topLevelReassigned.has(id.name) &&
                init !== undefined &&
                (isStaticInstructionExpr(init, blockScope, outerStaticNames) ||
                  isStaticArrayLiteral(init, blockScope, outerStaticNames));
              blockScope.bindings.set(id.name, { kind: isStatic ? "static" : "dynamic", init });
            } else {
              const names = new Set<string>();
              collectBindingNames(item.id, names);
              for (const name of names) blockScope.bindings.set(name, { kind: "dynamic", init: undefined });
            }
          }
          continue;
        }
        walkOuter(stmt, outerStaticNames, blockScope);
      }
      return;
    }

    if (node.type === "CallExpression") {
      const name = calleeName(node);
      if (name === "defineJudgeAgent") {
        checkDefineJudgeAgentCall(node, scope, outerStaticNames);
      }
      if (name !== undefined && EVAL_DEFINITION_CALLEES.has(name)) {
        const args = callArguments(node);
        const configArg = unwrap(args[0]);
        if (configArg?.type === "ObjectExpression") {
          for (const prop of nodesOf(configArg.properties)) {
            if (isEvalTestProperty(prop) && syntaxNode(prop.value) && isFunctionNode(prop.value)) {
              inspectTestFn(prop.value, outerStaticNames);
            } else {
              walkOuter(prop, outerStaticNames, scope);
            }
          }
          for (let i = 1; i < args.length; i++) walkOuter(args[i]!, outerStaticNames, scope);
          return;
        }
      }

      const callee = unwrap(node.callee);
      if (callee?.type === "MemberExpression") {
        const method = uncomputedMemberProperty(callee);
        if (method === "map" || method === "flatMap" || method === "reduce") {
          const args = callArguments(node);
          const cb = unwrap(args[0]);
          if (cb !== undefined && isFunctionNode(cb)) {
            if (syntaxNode(callee.object)) walkOuter(callee.object, outerStaticNames, scope);
            const nextOuter = new Set(outerStaticNames);
            const cbParams = method === "reduce" ? nodesOf(cb.params).slice(1) : nodesOf(cb.params);
            for (const param of cbParams) collectBindingNames(param, nextOuter);
            if (syntaxNode(cb.body)) walkOuter(cb.body, nextOuter, scope);
            for (let i = 1; i < args.length; i++) walkOuter(args[i]!, outerStaticNames, scope);
            return;
          }
        }
      }
    }

    if (node.type === "ForOfStatement") {
      if (syntaxNode(node.right)) walkOuter(node.right, outerStaticNames, scope);
      const nextOuter = new Set(outerStaticNames);
      collectBindingNames(node.left, nextOuter);
      if (syntaxNode(node.body)) walkOuter(node.body, nextOuter, scope);
      return;
    }

    for (const child of childNodes(node)) walkOuter(child, outerStaticNames, scope);
  };

  walkOuter(input.program, staticTopLevelNames, { parent: undefined, bindings: new Map() });
}
