// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { childNodes, sourcePosition, syntaxNode, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  collectBindingNames,
  collectImports,
  identifierName,
  memberProperty,
  nodesOf,
  objectProperty,
  uncomputedMemberProperty,
  unwrap,
  type ImportedBinding,
} from "./ast-utils.ts";
import { calledMethod, isFunctionNode, type EmitDiagnostic, type InlineEvalTest } from "./eval-body.ts";
import { countPromptUnits, extractStaticPrompt, LONG_SEND_PROMPT_LIMIT } from "./long-send-prompt.ts";

const LOADER_FUNCTIONS = new Set(["loadJson", "loadYaml", "loadText"]);
const TRIM_METHODS = new Set(["trim", "trimStart", "trimEnd"]);

function isExternalPromptImport(binding: ImportedBinding): boolean {
  return (
    binding.source !== "niceeval" && !binding.source.startsWith("niceeval/") && !binding.source.startsWith("node:")
  );
}

function collectLoaderNames(imports: ReadonlyMap<string, ImportedBinding>): {
  readonly functions: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
} {
  const functions = new Set<string>(LOADER_FUNCTIONS);
  const namespaces = new Set<string>();
  for (const binding of imports.values()) {
    if (binding.kind === "named" && binding.imported !== undefined && LOADER_FUNCTIONS.has(binding.imported)) {
      functions.add(binding.local);
    } else if (binding.kind === "namespace" && binding.source.startsWith("niceeval")) {
      namespaces.add(binding.local);
    }
  }
  return { functions, namespaces };
}

function exprFromLoader(
  raw: unknown,
  loaderFns: ReadonlySet<string>,
  loaderNamespaces: ReadonlySet<string>,
  loaderVars: ReadonlySet<string>,
): boolean {
  const node = unwrap(raw);
  if (node === undefined) return false;
  if (node.type === "AwaitExpression") {
    return exprFromLoader(node.argument, loaderFns, loaderNamespaces, loaderVars);
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return loaderVars.has(node.name);
  }
  if (node.type === "MemberExpression") {
    return exprFromLoader(node.object, loaderFns, loaderNamespaces, loaderVars);
  }
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    if (callee?.type === "Identifier" && typeof callee.name === "string" && loaderFns.has(callee.name)) {
      return true;
    }
    if (callee?.type === "MemberExpression") {
      const objId = identifierName(callee.object);
      const method = uncomputedMemberProperty(callee);
      if (objId !== undefined && method !== undefined && loaderNamespaces.has(objId) && LOADER_FUNCTIONS.has(method)) {
        return true;
      }
      return exprFromLoader(callee.object, loaderFns, loaderNamespaces, loaderVars);
    }
  }
  return false;
}

function collectTopLevelLoaderBindings(
  program: SyntaxNode,
  loaderFns: ReadonlySet<string>,
  loaderNamespaces: ReadonlySet<string>,
): Set<string> {
  const bindings = new Set<string>();
  for (const stmt of nodesOf(program.body)) {
    const decl = stmt.type === "ExportNamedDeclaration" && syntaxNode(stmt.declaration) ? stmt.declaration : stmt;
    if (decl.type !== "VariableDeclaration") continue;
    for (const item of nodesOf(decl.declarations)) {
      if (exprFromLoader(item.init, loaderFns, loaderNamespaces, bindings)) {
        collectBindingNames(item.id, bindings);
      }
    }
  }
  return bindings;
}

function collectFanoutParamsByEval(program: SyntaxNode): WeakMap<SyntaxNode, ReadonlySet<string>> {
  const byEval = new WeakMap<SyntaxNode, ReadonlySet<string>>();
  const visit = (node: SyntaxNode, params: ReadonlySet<string>): void => {
    if (node.type === "CallExpression") {
      const name = calleeName(node);
      if (name === "defineEval" || name === "defineScoreEval") {
        byEval.set(node, params);
        return;
      }
      const called = calledMethod(node);
      if (
        called !== undefined &&
        (called.method === "map" || called.method === "flatMap" || called.method === "reduce")
      ) {
        const args = callArguments(node);
        const cb = unwrap(args[0]);
        if (cb !== undefined && isFunctionNode(cb)) {
          visit(called.receiver, params);
          const next = new Set(params);
          const cbParams = called.method === "reduce" ? nodesOf(cb.params).slice(1) : nodesOf(cb.params);
          for (const param of cbParams) collectBindingNames(param, next);
          if (syntaxNode(cb.body)) visit(cb.body, next);
          for (let i = 1; i < args.length; i++) visit(args[i]!, params);
          return;
        }
      }
    }
    if (node.type === "ForOfStatement") {
      if (syntaxNode(node.right)) visit(node.right, params);
      const next = new Set(params);
      collectBindingNames(node.left, next);
      if (syntaxNode(node.body)) visit(node.body, next);
      return;
    }
    for (const child of childNodes(node)) visit(child, params);
  };
  visit(program, new Set());
  return byEval;
}

function rootIdentifierOfExpr(raw: unknown): string | undefined {
  let node = unwrap(raw);
  while (node !== undefined) {
    if (node.type === "Identifier" && typeof node.name === "string") return node.name;
    if (node.type === "MemberExpression") {
      node = unwrap(node.object);
      continue;
    }
    if (node.type === "CallExpression") {
      const called = calledMethod(node);
      if (called !== undefined && TRIM_METHODS.has(called.method) && callArguments(node).length === 0) {
        node = unwrap(called.receiver);
        continue;
      }
    }
    return undefined;
  }
  return undefined;
}

function unwrapTrim(raw: unknown): SyntaxNode | undefined {
  let node = unwrap(raw);
  while (node?.type === "CallExpression") {
    const called = calledMethod(node);
    if (called === undefined || !TRIM_METHODS.has(called.method) || callArguments(node).length !== 0) break;
    node = unwrap(called.receiver);
  }
  return node;
}

function countTopLevelSendRefs(
  evals: readonly InlineEvalTest[],
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();

  for (const item of evals) {
    const localDeclared = new Set<string>();
    const localSingleConsts = new Map<string, SyntaxNode>();
    const localAssignCounts = new Map<string, number>();
    const sendCalls: SyntaxNode[] = [];

    const scan = (node: SyntaxNode): void => {
      if (node.type === "VariableDeclarator") {
        collectBindingNames(node.id, localDeclared);
        const name = identifierName(node.id);
        const init = unwrap(node.init);
        if (name !== undefined) {
          localAssignCounts.set(name, (localAssignCounts.get(name) ?? 0) + 1);
          if (init !== undefined) localSingleConsts.set(name, init);
          else localSingleConsts.delete(name);
        }
      } else if (node.type === "AssignmentExpression") {
        const name = identifierName(node.left);
        if (name !== undefined) {
          localAssignCounts.set(name, (localAssignCounts.get(name) ?? 0) + 1);
          localSingleConsts.delete(name);
        }
      }
      const called = calledMethod(node);
      if (called?.method === "send" && callArguments(node).length >= 1) {
        sendCalls.push(node);
      }
      for (const child of childNodes(node)) scan(child);
    };
    scan(item.test);

    for (const [name, count] of localAssignCounts) {
      if (count > 1) localSingleConsts.delete(name);
    }

    for (const call of sendCalls) {
      const firstArg = unwrap(callArguments(call)[0]);
      if (firstArg === undefined) continue;
      let target: SyntaxNode | undefined =
        firstArg.type === "ObjectExpression" ? unwrap(objectProperty(firstArg, "text")?.value) : firstArg;
      target = unwrapTrim(target);
      const seenLocal = new Set<string>();
      while (target?.type === "Identifier" && typeof target.name === "string" && localSingleConsts.has(target.name)) {
        if (seenLocal.has(target.name)) break;
        seenLocal.add(target.name);
        target = unwrapTrim(localSingleConsts.get(target.name));
      }
      if (
        target?.type === "Identifier" &&
        typeof target.name === "string" &&
        !localDeclared.has(target.name) &&
        topLevelConsts.has(target.name)
      ) {
        counts.set(target.name, (counts.get(target.name) ?? 0) + 1);
      }
    }
  }

  return counts;
}

/**
 * Warns when `send()` pulls its prompt from an imported prompt dictionary or a
 * long/multiline top-level constant instead of inlining it at the call site.
 */
export function lintNonInlinePrompt(input: {
  readonly program: SyntaxNode;
  readonly source: string;
  readonly evals: readonly InlineEvalTest[];
  readonly topLevelConsts: ReadonlyMap<string, SyntaxNode>;
  readonly emit: EmitDiagnostic;
}): void {
  if (input.evals.length === 0) return;

  const imports = collectImports(input.program);
  const externalImportNames = new Set<string>();
  for (const [local, binding] of imports) {
    if (isExternalPromptImport(binding)) externalImportNames.add(local);
  }

  const { functions: loaderFns, namespaces: loaderNamespaces } = collectLoaderNames(imports);
  const topLevelLoaderBindings = collectTopLevelLoaderBindings(input.program, loaderFns, loaderNamespaces);
  const fanoutByEval = collectFanoutParamsByEval(input.program);
  const topLevelRefCounts = countTopLevelSendRefs(input.evals, input.topLevelConsts);

  for (const evalItem of input.evals) {
    const fanoutParams = new Set<string>(fanoutByEval.get(evalItem.definition) ?? []);
    const testParams = nodesOf(evalItem.test.params);
    if (testParams.length >= 2) collectBindingNames(testParams[1], fanoutParams);

    const localDeclared = new Set<string>();
    const localSingleConsts = new Map<string, SyntaxNode>();
    const localAssignCounts = new Map<string, number>();
    const localLoaderVars = new Set<string>(topLevelLoaderBindings);
    const sendCalls: SyntaxNode[] = [];

    const collectLocal = (node: SyntaxNode): void => {
      if (node.type === "VariableDeclarator") {
        collectBindingNames(node.id, localDeclared);
        const name = identifierName(node.id);
        const init = unwrap(node.init);
        if (name !== undefined) {
          localAssignCounts.set(name, (localAssignCounts.get(name) ?? 0) + 1);
          if (init !== undefined) localSingleConsts.set(name, init);
          else localSingleConsts.delete(name);
        }
        if (exprFromLoader(init, loaderFns, loaderNamespaces, localLoaderVars)) {
          collectBindingNames(node.id, localLoaderVars);
        }
      } else if (node.type === "AssignmentExpression") {
        const name = identifierName(node.left);
        if (name !== undefined) {
          localAssignCounts.set(name, (localAssignCounts.get(name) ?? 0) + 1);
          localSingleConsts.delete(name);
        }
      }

      const called = calledMethod(node);
      if (called?.method === "send" && callArguments(node).length >= 1) {
        sendCalls.push(node);
      }
      for (const child of childNodes(node)) collectLocal(child);
    };
    collectLocal(evalItem.test);

    for (const [name, count] of localAssignCounts) {
      if (count > 1) localSingleConsts.delete(name);
    }

    for (const call of sendCalls) {
      const firstArg = unwrap(callArguments(call)[0]);
      if (firstArg === undefined) continue;
      let target: SyntaxNode | undefined =
        firstArg.type === "ObjectExpression" ? unwrap(objectProperty(firstArg, "text")?.value) : firstArg;
      target = unwrapTrim(target);
      if (target === undefined) continue;

      // Follow single-assignment local aliases (e.g. `const p = PROMPTS.caseA; t.send(p)`)
      const seenLocal = new Set<string>();
      while (target?.type === "Identifier" && typeof target.name === "string" && localSingleConsts.has(target.name)) {
        if (seenLocal.has(target.name)) break;
        seenLocal.add(target.name);
        if (localLoaderVars.has(target.name) || fanoutParams.has(target.name)) {
          target = undefined;
          break;
        }
        target = unwrapTrim(localSingleConsts.get(target.name));
      }
      if (target === undefined) continue;

      // Exempt data-driven fanout (`row.*`) and loader-backed bindings (`loadJson`/`loadYaml`/`loadText`)
      if (exprFromLoader(target, loaderFns, loaderNamespaces, localLoaderVars)) continue;
      const rootId = rootIdentifierOfExpr(target);
      if (rootId !== undefined && (fanoutParams.has(rootId) || localLoaderVars.has(rootId))) continue;

      // Case 1: Imported prompt dictionary access (e.g. PROMPTS[key], prompts.caseA)
      if (
        target.type === "MemberExpression" &&
        rootId !== undefined &&
        externalImportNames.has(rootId) &&
        !localDeclared.has(rootId)
      ) {
        const exprText = input.source.slice(target.start, target.end).trim();
        input.emit(
          call.start,
          `t.send() prompt is pulled from an imported dictionary (${exprText}) instead of being written inline.`,
          'Inline the prompt directly at the t.send("...") call site so each eval is readable in one file, or add "// niceeval-lint-disable-next-line taste/non-inline-prompt -- <reason>" if an external dictionary is intentional.',
        );
        continue;
      }

      // Case 2: Top-level constant in this file (alias of imported dict, or long/multiline static prompt constant)
      if (
        target.type === "Identifier" &&
        typeof target.name === "string" &&
        !localDeclared.has(target.name) &&
        input.topLevelConsts.has(target.name)
      ) {
        const constName = target.name;
        const init = unwrapTrim(input.topLevelConsts.get(constName));
        if (init === undefined) continue;
        if (exprFromLoader(init, loaderFns, loaderNamespaces, topLevelLoaderBindings)) continue;

        const initRootId = rootIdentifierOfExpr(init);
        if (init.type === "MemberExpression" && initRootId !== undefined && externalImportNames.has(initRootId)) {
          const exprText = input.source.slice(init.start, init.end).trim();
          input.emit(
            call.start,
            `t.send() prompt references "${constName}", which pulls from imported dictionary ${exprText} instead of being written inline.`,
            'Inline the prompt directly at the t.send("...") call site so each eval is readable in one file, or add "// niceeval-lint-disable-next-line taste/non-inline-prompt -- <reason>" if an external dictionary is intentional.',
          );
          continue;
        }

        const extracted = extractStaticPrompt(init, input.topLevelConsts);
        if (extracted === undefined) continue;
        const units = extracted.segments.reduce((sum, segment) => sum + countPromptUnits(segment), 0);
        const hasNewline = extracted.segments.some((segment) => segment.includes("\n"));
        const spansMultipleLines =
          sourcePosition(input.source, init.start).line !== sourcePosition(input.source, init.end).line;
        const isMultiline = hasNewline || spansMultipleLines;
        const refCount = topLevelRefCounts.get(constName) ?? 1;

        // Exempt short single-line constants and short (<=15 unit) constants explicitly reused across call sites.
        if (units <= LONG_SEND_PROMPT_LIMIT && (!isMultiline || refCount >= 2)) continue;

        input.emit(
          call.start,
          `t.send() prompt references top-level constant "${constName}" instead of being written inline.`,
          'Inline the prompt directly at the t.send("...") call site so readers see the prompt in context, or add "// niceeval-lint-disable-next-line taste/non-inline-prompt -- <reason>" if keeping a constant is intentional.',
        );
        continue;
      }

      // Case 3: Local top-level static prompt dictionary property (e.g. `const PROMPTS = { caseA: "..." }; t.send(PROMPTS.caseA)`)
      if (
        target.type === "MemberExpression" &&
        rootId !== undefined &&
        !localDeclared.has(rootId) &&
        input.topLevelConsts.has(rootId)
      ) {
        const dictInit = unwrap(input.topLevelConsts.get(rootId));
        if (dictInit?.type !== "ObjectExpression") continue;
        const key = memberProperty(target);
        if (key === undefined) continue;
        const prop = objectProperty(dictInit, key);
        const propValue = unwrapTrim(prop?.value);
        if (propValue === undefined) continue;
        const extracted = extractStaticPrompt(propValue, input.topLevelConsts);
        if (extracted === undefined) continue;
        const units = extracted.segments.reduce((sum, segment) => sum + countPromptUnits(segment), 0);
        const hasNewline = extracted.segments.some((segment) => segment.includes("\n"));
        const spansMultipleLines =
          sourcePosition(input.source, propValue.start).line !== sourcePosition(input.source, propValue.end).line;
        if (units <= LONG_SEND_PROMPT_LIMIT && !hasNewline && !spansMultipleLines) continue;
        const exprText = input.source.slice(target.start, target.end).trim();
        input.emit(
          call.start,
          `t.send() prompt pulls a long or multiline string from top-level dictionary ${exprText} instead of being written inline.`,
          'Inline the prompt directly at the t.send("...") call site so readers see the prompt in context, or add "// niceeval-lint-disable-next-line taste/non-inline-prompt -- <reason>" if keeping a dictionary is intentional.',
        );
      }
    }
  }
}
