// @concord-file
// @concord-implements docs/feature/lint/cli.md
// @concord-implements docs/feature/lint/architecture.md

export type LintSeverity = "error" | "warning";

export type LintRuleId =
  | "assertion/unawaited-control"
  | "assertion/score-eval-ungated-or-stop"
  | "assertion/score-eval-dangling-check"
  | "assertion/constant-check"
  | "assertion/missing-data-zero-fallback"
  | "taste/manual-collection-count"
  | "taste/redundant-succeeded-label"
  | "taste/wrapped-definition"
  | "taste/loop-registered-assertions"
  | "taste/manual-waiting-loop"
  | "taste/judge-protocol-in-rubric"
  | "taste/manual-wall-clock-timing"
  | "taste/manual-git-diff-check"
  | "experiment/duplicate-config";

export interface LintRuleMeta {
  readonly id: LintRuleId;
  readonly defaultSeverity: LintSeverity;
  readonly tasteRef: string;
  readonly summary: string;
}

export interface LintDiagnostic {
  readonly ruleId: string;
  readonly severity: LintSeverity;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly suggestion: string;
  readonly tasteRef: string;
}

export const LINT_RULES: readonly LintRuleMeta[] = Object.freeze([
  Object.freeze({
    id: "assertion/unawaited-control",
    defaultSeverity: "error",
    tasteRef: "T-23",
    summary: "Require await on .require() and .orStop() control calls.",
  }),
  Object.freeze({
    id: "assertion/score-eval-ungated-or-stop",
    defaultSeverity: "error",
    tasteRef: "T-23",
    summary: "Disallow .orStop() without .gate() inside defineScoreEval.",
  }),
  Object.freeze({
    id: "assertion/score-eval-dangling-check",
    defaultSeverity: "warning",
    tasteRef: "T-23",
    summary: "Flag standalone assertions in defineScoreEval without .score(), .gate(), or .require().",
  }),
  Object.freeze({
    id: "assertion/constant-check",
    defaultSeverity: "error",
    tasteRef: "T-9",
    summary: "Disallow .check(true, ...) and .check(false, ...) boolean literal checks.",
  }),
  Object.freeze({
    id: "assertion/missing-data-zero-fallback",
    defaultSeverity: "error",
    tasteRef: "T-9",
    summary: "Disallow replacing missing usage, token, or cost data with 0 via ?? 0 or || 0.",
  }),
  Object.freeze({
    id: "taste/manual-collection-count",
    defaultSeverity: "warning",
    tasteRef: "T-17",
    summary: "Prefer countWhere()/filterWhere() over .check(items.filter(...).length, ...).",
  }),
  Object.freeze({
    id: "taste/redundant-succeeded-label",
    defaultSeverity: "warning",
    tasteRef: "T-23",
    summary: "Avoid redundant .label() text that merely restates .succeeded().",
  }),
  Object.freeze({
    id: "taste/wrapped-definition",
    defaultSeverity: "warning",
    tasteRef: "T-35",
    summary: "Write defineEval()/defineExperiment() directly instead of wrapping in factory helpers.",
  }),
  Object.freeze({
    id: "taste/loop-registered-assertions",
    defaultSeverity: "warning",
    tasteRef: "T-37",
    summary: "Flatten assertions in test(t) instead of registering static rubric/score tables in a loop.",
  }),
  Object.freeze({
    id: "taste/manual-waiting-loop",
    defaultSeverity: "warning",
    tasteRef: "T-39",
    summary: 'Prefer t.send(prompt, { user }) or t.user() over manual status === "waiting" or .respond() loops.',
  }),
  Object.freeze({
    id: "taste/judge-protocol-in-rubric",
    defaultSeverity: "warning",
    tasteRef: "T-39",
    summary: "Write binary .judge() rubrics as statements without Y/N or YES/NO protocol instructions.",
  }),
  Object.freeze({
    id: "taste/manual-wall-clock-timing",
    defaultSeverity: "warning",
    tasteRef: "T-9",
    summary: "Prefer t.elapsedMs or application business time over Date.now()/performance.now() inside test(t).",
  }),
  Object.freeze({
    id: "taste/manual-git-diff-check",
    defaultSeverity: "warning",
    tasteRef: "T-36",
    summary: "Prefer native t.sandbox file assertions over running git status or git diff in test(t).",
  }),
  Object.freeze({
    id: "experiment/duplicate-config",
    defaultSeverity: "warning",
    tasteRef: "T-13",
    summary: "Flag distinct Experiments that evaluate to identical execution config, selected Evals, and attempts.",
  }),
]);

export const LINT_RULE_IDS: readonly LintRuleId[] = Object.freeze(LINT_RULES.map((rule) => rule.id));

const RULE_MAP: ReadonlyMap<string, LintRuleMeta> = new Map(LINT_RULES.map((rule) => [rule.id, rule]));

export function ruleMeta(id: LintRuleId): LintRuleMeta {
  const found = RULE_MAP.get(id);
  if (found === undefined) throw new Error(`Unknown built-in lint rule: ${id}`);
  return found;
}

export type SelectedRulesResult =
  | { readonly ok: true; readonly rules: readonly LintRuleId[] }
  | { readonly ok: false; readonly unknown: readonly string[] };

export function selectLintRules(requested: readonly string[] | undefined): SelectedRulesResult {
  if (requested === undefined || requested.length === 0) {
    return { ok: true, rules: LINT_RULE_IDS };
  }
  const unknown: string[] = [];
  const selected = new Set<LintRuleId>();
  for (const raw of requested) {
    const id = raw.trim();
    const meta = RULE_MAP.get(id);
    if (meta === undefined) {
      unknown.push(raw);
    } else {
      selected.add(meta.id);
    }
  }
  if (unknown.length > 0) {
    return { ok: false, unknown: [...new Set(unknown)].toSorted() };
  }
  return { ok: true, rules: LINT_RULE_IDS.filter((id) => selected.has(id)) };
}

export function compareDiagnostics(left: LintDiagnostic, right: LintDiagnostic): number {
  return (
    left.file.localeCompare(right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    left.ruleId.localeCompare(right.ruleId)
  );
}
