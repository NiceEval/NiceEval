// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { dirname, resolve } from "node:path";
import { evalPrefixPredicate } from "../shared/aggregate.ts";
import { sourcePosition, syntaxNode, walkSyntax, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  collectTopLevelConsts,
  defaultExportNode,
  identifierName,
  nodesOf,
  objectProperty,
  propertyKeyName,
  staticNumber,
  staticString,
  uncomputedMemberProperty,
  unwrap,
} from "./ast-utils.ts";
import { compareDiagnostics, ruleMeta, type LintDiagnostic, type LintRuleId } from "./catalog.ts";
import { isSuppressed, type SuppressionIndex } from "./suppressions.ts";

export type EvaluationKind = "pass" | "score";

export interface ParsedEvalEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly evalId: string;
  readonly source: string;
  readonly program: SyntaxNode;
  readonly suppressions: SuppressionIndex;
}

export interface ParsedEvalGroupEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly source: string;
  readonly program: SyntaxNode;
  readonly suppressions: SuppressionIndex;
}

export interface ParsedExperimentMetaEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly experimentId: string;
  readonly source: string;
  readonly program: SyntaxNode;
  readonly suppressions: SuppressionIndex;
}

export interface ParsedHelperEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly source: string;
  readonly program: SyntaxNode;
}

const PASS_CALLEES = new Set(["defineEval"]);
const SCORE_CALLEES = new Set(["defineScoreEval"]);
const ADAPTER_CALLEES = new Set(["defineAgent", "defineAdapter"]);

interface EvalStaticFacts {
  readonly evalId: string;
  readonly relativePath: string;
  readonly kinds: ReadonlySet<EvaluationKind>;
  readonly maxTimeoutMs: number | undefined;
}

function collectEvalFactsFromExpr(
  raw: unknown,
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
  kinds: Set<EvaluationKind>,
  timeouts: number[],
  seen: Set<string>,
): void {
  const node = unwrap(raw);
  if (node === undefined) return;
  if (node.type === "Identifier" && typeof node.name === "string") {
    if (seen.has(node.name)) return;
    seen.add(node.name);
    const init = topLevelConsts.get(node.name);
    if (init !== undefined) collectEvalFactsFromExpr(init, topLevelConsts, kinds, timeouts, seen);
    return;
  }
  if (node.type === "CallExpression") {
    const name = calleeName(node);
    if (name !== undefined && (PASS_CALLEES.has(name) || SCORE_CALLEES.has(name))) {
      kinds.add(SCORE_CALLEES.has(name) ? "score" : "pass");
      const arg0 = unwrap(callArguments(node)[0]);
      if (arg0?.type === "ObjectExpression") {
        const timeoutProp = objectProperty(arg0, "timeoutMs");
        if (timeoutProp !== undefined && syntaxNode(timeoutProp.value)) {
          const timeoutVal = staticNumber(timeoutProp.value, topLevelConsts);
          if (timeoutVal !== undefined && timeoutVal > 0) timeouts.push(timeoutVal);
        }
      }
      return;
    }
    // Handle Object.fromEntries(items.map(...)) or items.map(...)
    walkSyntax(node, (inner) => {
      if (inner.type !== "CallExpression") return;
      const innerName = calleeName(inner);
      if (innerName !== undefined && (PASS_CALLEES.has(innerName) || SCORE_CALLEES.has(innerName))) {
        kinds.add(SCORE_CALLEES.has(innerName) ? "score" : "pass");
        const arg0 = unwrap(callArguments(inner)[0]);
        if (arg0?.type === "ObjectExpression") {
          const timeoutProp = objectProperty(arg0, "timeoutMs");
          if (timeoutProp !== undefined && syntaxNode(timeoutProp.value)) {
            const timeoutVal = staticNumber(timeoutProp.value, topLevelConsts);
            if (timeoutVal !== undefined && timeoutVal > 0) timeouts.push(timeoutVal);
          }
        }
      }
    });
    return;
  }
  if (node.type === "ArrayExpression") {
    for (const el of nodesOf(node.elements)) {
      collectEvalFactsFromExpr(el, topLevelConsts, kinds, timeouts, seen);
    }
    return;
  }
  if (node.type === "ObjectExpression") {
    for (const prop of nodesOf(node.properties)) {
      if (prop.type === "Property" && syntaxNode(prop.value)) {
        collectEvalFactsFromExpr(prop.value, topLevelConsts, kinds, timeouts, seen);
      } else if (prop.type === "SpreadElement" && syntaxNode(prop.argument)) {
        collectEvalFactsFromExpr(prop.argument, topLevelConsts, kinds, timeouts, seen);
      }
    }
  }
}

function extractEvalStaticFacts(entry: ParsedEvalEntry): EvalStaticFacts {
  const topLevelConsts = collectTopLevelConsts(entry.program);
  const kinds = new Set<EvaluationKind>();
  const timeouts: number[] = [];
  const exportDecl = defaultExportNode(entry.program);
  if (exportDecl !== undefined) {
    collectEvalFactsFromExpr(exportDecl.declaration, topLevelConsts, kinds, timeouts, new Set());
  }
  return {
    evalId: entry.evalId,
    relativePath: entry.relativePath,
    kinds,
    maxTimeoutMs: timeouts.length > 0 ? Math.max(...timeouts) : undefined,
  };
}

function resolveImportCandidates(fromAbsPath: string, specifier: string): readonly string[] {
  const base = resolve(dirname(fromAbsPath), specifier);
  const candidates = [base];
  if (/\.(?:js|mjs|cjs)$/u.test(base)) {
    const stem = base.replace(/\.(?:js|mjs|cjs)$/u, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (!/\.[cm]?[jt]sx?$/u.test(base)) {
    candidates.push(`${base}.ts`, `${base}.tsx`, resolve(base, "index.ts"), resolve(base, "index.tsx"));
  }
  return candidates;
}

function resolveStaticStringArray(
  raw: unknown,
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
): readonly string[] | undefined {
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") {
    const init = topLevelConsts.get(node.name);
    return init === undefined ? undefined : resolveStaticStringArray(init, topLevelConsts);
  }
  if (node.type !== "ArrayExpression") return undefined;
  const values: string[] = [];
  for (const el of nodesOf(node.elements)) {
    const str = staticString(el);
    if (str === undefined) return undefined;
    values.push(str);
  }
  return values;
}

function resolveExperimentConfigObject(program: SyntaxNode): {
  readonly configObj: SyntaxNode | undefined;
  readonly topLevelConsts: ReadonlyMap<string, SyntaxNode>;
} {
  const topLevelConsts = collectTopLevelConsts(program);
  const exportDecl = defaultExportNode(program);
  if (exportDecl === undefined) return { configObj: undefined, topLevelConsts };
  const rawDecl = unwrap(exportDecl.declaration);
  const resolved =
    rawDecl?.type === "Identifier" && typeof rawDecl.name === "string"
      ? (topLevelConsts.get(rawDecl.name) ?? rawDecl)
      : rawDecl;
  if (resolved?.type !== "CallExpression" || calleeName(resolved) !== "defineExperiment") {
    return { configObj: undefined, topLevelConsts };
  }
  const arg0 = unwrap(callArguments(resolved)[0]);
  return { configObj: arg0?.type === "ObjectExpression" ? arg0 : undefined, topLevelConsts };
}

function degradedCoverageChannels(program: SyntaxNode): readonly string[] {
  const topLevelConsts = collectTopLevelConsts(program);
  const degraded: string[] = [];

  const inspectCoverageObj = (raw: unknown, seen: Set<string>): void => {
    const node = unwrap(raw);
    if (node === undefined) return;
    if (node.type === "Identifier" && typeof node.name === "string") {
      if (seen.has(node.name)) return;
      seen.add(node.name);
      const init = topLevelConsts.get(node.name);
      if (init !== undefined) inspectCoverageObj(init, seen);
      return;
    }
    if (node.type !== "ObjectExpression") return;
    for (const prop of nodesOf(node.properties)) {
      const channel = propertyKeyName(prop);
      if (channel === undefined || !syntaxNode(prop.value)) continue;
      const val = unwrap(prop.value);
      if (val?.type !== "ObjectExpression") continue;
      const statusProp = objectProperty(val, "status");
      if (statusProp === undefined || !syntaxNode(statusProp.value)) continue;
      const status = staticString(statusProp.value);
      if (status === "partial" || status === "unavailable") {
        degraded.push(`${channel}: ${status}`);
      }
    }
  };

  walkSyntax(program, (node) => {
    if (node.type !== "CallExpression") return;
    const name = calleeName(node);
    if (name === undefined || !ADAPTER_CALLEES.has(name)) return;
    const arg0 = unwrap(callArguments(node)[0]);
    if (arg0?.type !== "ObjectExpression") return;
    const covProp = objectProperty(arg0, "evidenceCoverage");
    if (covProp !== undefined && syntaxNode(covProp.value)) {
      inspectCoverageObj(covProp.value, new Set());
    }
  });

  return [...new Set(degraded)].toSorted();
}

function findEvidenceJudgeCallOffsets(program: SyntaxNode): readonly number[] {
  const topLevelConsts = collectTopLevelConsts(program);
  const offsets: number[] = [];
  walkSyntax(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrap(node.callee);
    if (callee?.type !== "MemberExpression" || uncomputedMemberProperty(callee) !== "judge") return;
    const args = callArguments(node);
    if (args.length !== 2) return;
    const rawOpts = unwrap(args[1]);
    const opts =
      rawOpts?.type === "Identifier" && typeof rawOpts.name === "string"
        ? (topLevelConsts.get(rawOpts.name) ?? rawOpts)
        : rawOpts;
    if (opts?.type === "ObjectExpression" && objectProperty(opts, "evidence") !== undefined) {
      offsets.push(node.start);
    }
  });
  return offsets;
}

/**
 * Pure static cross-file checks:
 * - `experiment/mixed-evaluation-kind`
 * - `experiment/timeout-truncates-eval`
 * - `assertion/judge-evidence-partial-coverage`
 */
export function lintCrossFileRules(input: {
  readonly evals: readonly ParsedEvalEntry[];
  readonly evalGroups: readonly ParsedEvalGroupEntry[];
  readonly experiments: readonly ParsedExperimentMetaEntry[];
  readonly helpers: readonly ParsedHelperEntry[];
  readonly enabledRules: ReadonlySet<LintRuleId>;
  readonly filterFiles: ReadonlySet<string> | undefined;
}): readonly LintDiagnostic[] {
  const checkMixed = input.enabledRules.has("experiment/mixed-evaluation-kind");
  const checkTimeout = input.enabledRules.has("experiment/timeout-truncates-eval");
  const checkEvidenceJudge = input.enabledRules.has("assertion/judge-evidence-partial-coverage");
  if (!checkMixed && !checkTimeout && !checkEvidenceJudge) return [];

  const diagnostics: LintDiagnostic[] = [];
  const evalFactsByAbsPath = new Map<string, EvalStaticFacts>();
  const allEvalFacts: EvalStaticFacts[] = [];

  for (const evalEntry of input.evals) {
    const facts = extractEvalStaticFacts(evalEntry);
    evalFactsByAbsPath.set(evalEntry.absolutePath, facts);
    allEvalFacts.push(facts);
  }

  const inScope = (relPath: string): boolean => input.filterFiles === undefined || input.filterFiles.has(relPath);

  // 1. experiment/mixed-evaluation-kind on eval-group.ts
  if (checkMixed) {
    const meta = ruleMeta("experiment/mixed-evaluation-kind");

    for (const group of input.evalGroups) {
      if (!inScope(group.relativePath)) continue;
      const topLevelConsts = collectTopLevelConsts(group.program);
      const importMap = new Map<string, string>();

      for (const stmt of nodesOf(group.program.body)) {
        if (stmt.type !== "ImportDeclaration" || !syntaxNode(stmt.source) || typeof stmt.source.value !== "string") {
          continue;
        }
        const specifier = stmt.source.value;
        if (!specifier.startsWith(".")) continue;
        const candidates = resolveImportCandidates(group.absolutePath, specifier);
        const target = candidates.find((candidate) => evalFactsByAbsPath.has(candidate));
        if (target === undefined) continue;
        for (const spec of nodesOf(stmt.specifiers)) {
          if (spec.type === "ImportDefaultSpecifier") {
            const local = identifierName(spec.local);
            if (local !== undefined) importMap.set(local, target);
          }
        }
      }

      const exportDecl = defaultExportNode(group.program);
      if (exportDecl === undefined) continue;
      const rawDecl = unwrap(exportDecl.declaration);
      const resolved =
        rawDecl?.type === "Identifier" && typeof rawDecl.name === "string"
          ? (topLevelConsts.get(rawDecl.name) ?? rawDecl)
          : rawDecl;
      if (resolved?.type !== "CallExpression" || calleeName(resolved) !== "defineEvalGroup") continue;
      const arg0 = unwrap(callArguments(resolved)[0]);
      if (arg0?.type !== "ObjectExpression") continue;
      const evalsProp = objectProperty(arg0, "evals");
      if (evalsProp === undefined || !syntaxNode(evalsProp.value)) continue;
      const evalsArr = unwrap(evalsProp.value);
      if (evalsArr?.type !== "ArrayExpression") continue;

      const passIds: string[] = [];
      const scoreIds: string[] = [];
      for (const el of nodesOf(evalsArr.elements)) {
        const name = identifierName(el);
        if (name === undefined) continue;
        const targetAbs = importMap.get(name);
        if (targetAbs === undefined) continue;
        const facts = evalFactsByAbsPath.get(targetAbs);
        if (facts === undefined) continue;
        if (facts.kinds.has("pass")) passIds.push(facts.evalId);
        if (facts.kinds.has("score")) scoreIds.push(facts.evalId);
      }

      if (passIds.length > 0 && scoreIds.length > 0) {
        const { line, column } = sourcePosition(group.source, evalsProp.start);
        if (!isSuppressed(group.suppressions, line, meta.id)) {
          diagnostics.push({
            ruleId: meta.id,
            severity: meta.defaultSeverity,
            file: group.relativePath,
            line,
            column,
            message: `Eval Group mixes pass (${passIds.join(", ")}) and score (${scoreIds.join(", ")}) evals.`,
            suggestion: "Split pass (defineEval) and score (defineScoreEval) evals into separate eval groups.",
            tasteRef: meta.tasteRef,
          });
        }
      }
    }

    // 1b. experiment/mixed-evaluation-kind on experiments with static evals: [...]
    for (const exp of input.experiments) {
      if (!inScope(exp.relativePath)) continue;
      const { configObj, topLevelConsts } = resolveExperimentConfigObject(exp.program);
      if (configObj === undefined) continue;
      const evalsProp = objectProperty(configObj, "evals");
      if (evalsProp === undefined || !syntaxNode(evalsProp.value)) continue;
      const patterns = resolveStaticStringArray(evalsProp.value, topLevelConsts);
      if (patterns === undefined || patterns.length === 0) continue;

      const matches = evalPrefixPredicate([...patterns]);
      const passIds: string[] = [];
      const scoreIds: string[] = [];
      for (const facts of allEvalFacts) {
        if (!matches(facts.evalId)) continue;
        if (facts.kinds.has("pass")) passIds.push(facts.evalId);
        if (facts.kinds.has("score")) scoreIds.push(facts.evalId);
      }

      if (passIds.length > 0 && scoreIds.length > 0) {
        const { line, column } = sourcePosition(exp.source, evalsProp.start);
        if (!isSuppressed(exp.suppressions, line, meta.id)) {
          diagnostics.push({
            ruleId: meta.id,
            severity: meta.defaultSeverity,
            file: exp.relativePath,
            line,
            column,
            message: `Experiment "${exp.experimentId}" selects both pass (${passIds.slice(0, 3).join(", ")}${passIds.length > 3 ? ", ..." : ""}) and score (${scoreIds.slice(0, 3).join(", ")}${scoreIds.length > 3 ? ", ..." : ""}) evals.`,
            suggestion: "Split pass and score evals into separate Experiments so evaluation kinds stay homogeneous.",
            tasteRef: meta.tasteRef,
          });
        }
      }
    }
  }

  // 2. experiment/timeout-truncates-eval
  if (checkTimeout) {
    const meta = ruleMeta("experiment/timeout-truncates-eval");
    for (const exp of input.experiments) {
      if (!inScope(exp.relativePath)) continue;
      const { configObj, topLevelConsts } = resolveExperimentConfigObject(exp.program);
      if (configObj === undefined) continue;
      const timeoutProp = objectProperty(configObj, "timeoutMs");
      if (timeoutProp === undefined || !syntaxNode(timeoutProp.value)) continue;
      const expTimeoutMs = staticNumber(timeoutProp.value, topLevelConsts);
      if (expTimeoutMs === undefined || expTimeoutMs <= 0) continue;

      let selectedFacts: readonly EvalStaticFacts[];
      const evalsProp = objectProperty(configObj, "evals");
      if (evalsProp === undefined || !syntaxNode(evalsProp.value)) {
        selectedFacts = allEvalFacts;
      } else {
        const star = staticString(evalsProp.value);
        if (star === "*") {
          selectedFacts = allEvalFacts;
        } else {
          const patterns = resolveStaticStringArray(evalsProp.value, topLevelConsts);
          if (patterns === undefined) continue;
          const matches = evalPrefixPredicate([...patterns]);
          selectedFacts = allEvalFacts.filter((facts) => matches(facts.evalId));
        }
      }

      const truncated = selectedFacts
        .filter((facts) => facts.maxTimeoutMs !== undefined && expTimeoutMs < facts.maxTimeoutMs)
        .toSorted((a, b) => a.evalId.localeCompare(b.evalId));

      if (truncated.length > 0) {
        const { line, column } = sourcePosition(exp.source, timeoutProp.start);
        if (!isSuppressed(exp.suppressions, line, meta.id)) {
          const maxEvalTimeout = Math.max(...truncated.map((item) => item.maxTimeoutMs!));
          const preview = truncated
            .slice(0, 3)
            .map((item) => `${item.evalId} (${item.maxTimeoutMs}ms)`)
            .join(", ");
          const extra = truncated.length > 3 ? ` (+${truncated.length - 3} more)` : "";
          diagnostics.push({
            ruleId: meta.id,
            severity: meta.defaultSeverity,
            file: exp.relativePath,
            line,
            column,
            message: `Experiment timeoutMs (${expTimeoutMs}ms) is shorter than selected eval timeoutMs: ${preview}${extra}.`,
            suggestion: `Increase experiment timeoutMs to at least ${maxEvalTimeout}ms or omit timeoutMs so eval-level timeouts are not truncated.`,
            tasteRef: meta.tasteRef,
          });
        }
      }
    }
  }

  // 3. assertion/judge-evidence-partial-coverage
  if (checkEvidenceJudge) {
    const meta = ruleMeta("assertion/judge-evidence-partial-coverage");
    const helperByAbsPath = new Map<string, ParsedHelperEntry>();
    const degradedByAbsPath = new Map<string, readonly string[]>();

    for (const helper of input.helpers) {
      helperByAbsPath.set(helper.absolutePath, helper);
      const degraded = degradedCoverageChannels(helper.program);
      if (degraded.length > 0) {
        degradedByAbsPath.set(helper.absolutePath, degraded);
      }
    }

    // Follow 1-hop re-exports (e.g., adapter/index.ts exporting from ./agent.ts).
    for (const helper of input.helpers) {
      if (degradedByAbsPath.has(helper.absolutePath)) continue;
      const inherited: string[] = [];
      for (const stmt of nodesOf(helper.program.body)) {
        if (
          (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportAllDeclaration") &&
          syntaxNode(stmt.source) &&
          typeof stmt.source.value === "string" &&
          stmt.source.value.startsWith(".")
        ) {
          for (const candidate of resolveImportCandidates(helper.absolutePath, stmt.source.value)) {
            const found = degradedByAbsPath.get(candidate);
            if (found !== undefined) inherited.push(...found);
          }
        }
      }
      if (inherited.length > 0) {
        degradedByAbsPath.set(helper.absolutePath, [...new Set(inherited)].toSorted());
      }
    }

    if (degradedByAbsPath.size > 0) {
      for (const evalEntry of input.evals) {
        if (!inScope(evalEntry.relativePath)) continue;
        const evidenceJudgeOffsets = findEvidenceJudgeCallOffsets(evalEntry.program);
        if (evidenceJudgeOffsets.length === 0) continue;

        const matchedAdapters: { readonly path: string; readonly channels: readonly string[] }[] = [];
        for (const stmt of nodesOf(evalEntry.program.body)) {
          if (stmt.type !== "ImportDeclaration" || !syntaxNode(stmt.source) || typeof stmt.source.value !== "string") {
            continue;
          }
          if (!stmt.source.value.startsWith(".")) continue;
          for (const candidate of resolveImportCandidates(evalEntry.absolutePath, stmt.source.value)) {
            const channels = degradedByAbsPath.get(candidate);
            const helper = helperByAbsPath.get(candidate);
            if (channels !== undefined && helper !== undefined) {
              matchedAdapters.push({ path: helper.relativePath, channels });
            }
          }
        }

        if (matchedAdapters.length === 0) continue;
        const firstAdapter = matchedAdapters[0]!;
        for (const offset of evidenceJudgeOffsets) {
          const { line, column } = sourcePosition(evalEntry.source, offset);
          if (isSuppressed(evalEntry.suppressions, line, meta.id)) continue;
          diagnostics.push({
            ruleId: meta.id,
            severity: meta.defaultSeverity,
            file: evalEntry.relativePath,
            line,
            column,
            message: `judge(..., { evidence }) is used with adapter "${firstAdapter.path}" whose evidenceCoverage declares non-complete channels (${firstAdapter.channels.join(", ")}).`,
            suggestion:
              "Use judge()/grade() on the observed subset or complete adapter evidenceCoverage before requiring evidence-grounded citations.",
            tasteRef: meta.tasteRef,
          });
        }
      }
    }
  }

  return diagnostics.toSorted(compareDiagnostics);
}
