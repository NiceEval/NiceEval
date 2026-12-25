// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { dirname, resolve } from "node:path";
import { sourcePosition, syntaxNode, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  collectTopLevelConsts,
  defaultExportNode,
  identifierName,
  nodesOf,
  staticString,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";
import { ruleMeta, type LintDiagnostic } from "./catalog.ts";
import { isSuppressed, type SuppressionIndex } from "./suppressions.ts";

const RULE_ID = "taste/wrapped-definition";

const DIRECT_DEFINITION_CALLEES = new Set(["defineEval", "defineScoreEval", "defineExperiment", "defineEvalGroup"]);

export type DefinitionFileKind = "eval" | "eval-group" | "experiment";

export interface DefinitionEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly kind: DefinitionFileKind;
  readonly source: string;
  readonly program: SyntaxNode;
  readonly suppressions: SuppressionIndex;
}

interface Wrapping {
  readonly offset: number;
  readonly factory: string;
  readonly message: string;
  readonly suggestion: string;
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

function findWrapping(entry: DefinitionEntry): Wrapping | undefined {
  const statement = defaultExportNode(entry.program);
  if (statement === undefined) return undefined;
  const topLevelConsts = collectTopLevelConsts(entry.program);
  const resolveConst = (raw: unknown): SyntaxNode | undefined => {
    const node = unwrap(raw);
    return node?.type === "Identifier" && typeof node.name === "string"
      ? (topLevelConsts.get(node.name) ?? node)
      : node;
  };

  const declaration = resolveConst(statement.declaration);
  if (declaration?.type !== "CallExpression") return undefined;
  const callee = unwrap(declaration.callee);
  let direct = false;
  let isDefineExperiment = false;
  if (callee?.type === "Identifier" && typeof callee.name === "string") {
    direct = DIRECT_DEFINITION_CALLEES.has(callee.name);
    isDefineExperiment = callee.name === "defineExperiment";
  } else if (callee?.type === "MemberExpression") {
    const property = uncomputedMemberProperty(callee);
    direct =
      property !== undefined &&
      (DIRECT_DEFINITION_CALLEES.has(property) || property === "map" || property === "fromEntries");
    isDefineExperiment = property === "defineExperiment";
  }
  if (!direct && entry.kind === "eval" && isObjectFromEntriesMap(declaration, topLevelConsts)) direct = true;

  if (!direct) {
    const factory = calleeName(declaration) ?? "factory";
    const expected =
      entry.kind === "experiment"
        ? "defineExperiment({...})"
        : entry.kind === "eval-group"
          ? "defineEvalGroup({...})"
          : "defineEval({...}) or defineScoreEval({...})";
    return {
      offset: statement.start,
      factory,
      message: `Default export wraps the ${entry.kind} definition inside ${factory}(...).`,
      suggestion: `Expand ${expected} directly in the entry file so readers see the full definition without jumping through a factory.`,
    };
  }
  if (!isDefineExperiment) return undefined;
  const config = resolveConst(callArguments(declaration)[0]);
  if (config?.type !== "CallExpression") return undefined;
  const factory = calleeName(config) ?? "factory";
  return {
    offset: config.start,
    factory,
    message: `defineExperiment() receives a factory call ${factory}(...) instead of an inline object literal.`,
    suggestion:
      "Write defineExperiment({ ... }) directly with explicit fields instead of hiding config inside a factory call.",
  };
}

/** Names the module that declares `factory`, so two files share a key only when they call the same function. */
function factoryOrigin(entry: DefinitionEntry, factory: string): string {
  for (const statement of nodesOf(entry.program.body)) {
    if (statement.type !== "ImportDeclaration") continue;
    const specifier = nodesOf(statement.specifiers).find((item) => identifierName(item.local) === factory);
    const from = staticString(statement.source);
    if (specifier === undefined || from === undefined) continue;
    const imported = syntaxNode(specifier.imported) ? (identifierName(specifier.imported) ?? factory) : specifier.type;
    const path = from.startsWith(".") ? resolve(dirname(entry.absolutePath), from) : from;
    return JSON.stringify([path.replace(/\.[cm]?[jt]sx?$/u, ""), imported]);
  }
  return JSON.stringify([entry.absolutePath, factory]);
}

/** Reports each definition factory once, at the first file that uses it and does not suppress the rule. */
export function lintWrappedDefinitions(entries: readonly DefinitionEntry[]): readonly LintDiagnostic[] {
  const byFactory = new Map<string, { readonly entry: DefinitionEntry; readonly wrapping: Wrapping }[]>();
  for (const entry of entries.toSorted((left, right) => left.relativePath.localeCompare(right.relativePath))) {
    const wrapping = findWrapping(entry);
    if (wrapping === undefined) continue;
    const { line } = sourcePosition(entry.source, wrapping.offset);
    if (isSuppressed(entry.suppressions, line, RULE_ID)) continue;
    const key = factoryOrigin(entry, wrapping.factory);
    const uses = byFactory.get(key) ?? [];
    uses.push({ entry, wrapping });
    byFactory.set(key, uses);
  }

  const meta = ruleMeta(RULE_ID);
  return [...byFactory.values()].map((uses): LintDiagnostic => {
    const { entry, wrapping } = uses[0]!;
    const others = uses.length - 1;
    return {
      ruleId: RULE_ID,
      severity: meta.defaultSeverity,
      file: entry.relativePath,
      ...sourcePosition(entry.source, wrapping.offset),
      message: others === 0 ? wrapping.message : `${wrapping.message} Other files using it: ${others}.`,
      suggestion: wrapping.suggestion,
      tasteRef: meta.tasteRef,
    };
  });
}
