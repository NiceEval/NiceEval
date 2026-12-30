// @concord-file
// @concord-implements docs/feature/lint/cli.md
// @concord-implements docs/feature/lint/architecture.md

/** Severity level of a NiceEval static lint diagnostic. */
export type LintSeverity = "error" | "warning";

/** Identifier of a built-in NiceEval static lint rule. */
export type LintRuleId =
  | "assertion/unawaited-control"
  | "assertion/awaited-non-control"
  | "assertion/score-eval-dangling-check"
  | "assertion/score-in-pass-eval"
  | "assertion/constant-check"
  | "assertion/map-value-is-defined"
  | "assertion/missing-data-zero-fallback"
  | "assertion/missing-evidence-coercion"
  | "assertion/nullable-equals-expected"
  | "assertion/conditional-registration"
  | "assertion/dynamic-label"
  | "assertion/duplicate-label"
  | "assertion/dynamic-score-weight"
  | "assertion/dynamic-grade-criteria"
  | "assertion/judge-evidence-partial-coverage"
  | "assertion/answer-in-prompt"
  | "eval/missing-default-export"
  | "eval/no-checks"
  | "eval/unchecked-sandbox-setup"
  | "config/judge-missing-context-window"
  | "config/non-declarative-env-load"
  | "config/hardcoded-remote-url"
  | "sandbox/compose-unsafe-config"
  | "sandbox/compose-fixed-host-port"
  | "sandbox/setup-in-test"
  | "sandbox/multi-step-setup"
  | "sandbox/cache-bypass"
  | "security/secret-env-in-prompt-or-layer"
  | "experiment/duplicate-config"
  | "experiment/mixed-evaluation-kind"
  | "experiment/timeout-truncates-eval"
  | "taste/manual-collection-count"
  | "taste/boolean-collapsed-check"
  | "taste/constant-subject"
  | "taste/redundant-succeeded-label"
  | "taste/wrapped-definition"
  | "taste/loop-registered-assertions"
  | "taste/manual-waiting-loop"
  | "taste/judge-protocol-in-rubric"
  | "taste/judge-truncated-or-filtered-material"
  | "taste/single-item-grade-checklist"
  | "taste/manual-wall-clock-timing"
  | "taste/manual-git-diff-check"
  | "taste/hidden-assertion-helper"
  | "taste/private-store-access"
  | "taste/agent-judge-warmup-chat"
  | "taste/dynamic-agent-judge-instructions"
  | "taste/long-send-prompt"
  | "taste/non-inline-prompt"
  | "taste/multi-eval-in-single-file";

/** Catalog metadata describing one built-in NiceEval lint rule. */
export type LintRuleMeta = {
  readonly id: LintRuleId;
  readonly defaultSeverity: LintSeverity;
  readonly tasteRef: string;
  readonly summary: string;
};

/** A single static lint finding reported for a NiceEval project file. */
export type LintDiagnostic = {
  readonly ruleId: string;
  readonly severity: LintSeverity;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly suggestion: string;
  readonly tasteRef: string;
};

/** Complete catalog of built-in NiceEval lint rules and their metadata. */
export const LINT_RULES: readonly LintRuleMeta[] = Object.freeze([
  Object.freeze({
    id: "assertion/unawaited-control",
    defaultSeverity: "error",
    tasteRef: "T-23",
    summary: "Require await on .require() control calls.",
  }),
  Object.freeze({
    id: "assertion/awaited-non-control",
    defaultSeverity: "error",
    tasteRef: "T-23",
    summary: "Disallow awaiting synchronous assertion chains that lack .require().",
  }),
  Object.freeze({
    id: "assertion/score-eval-dangling-check",
    defaultSeverity: "error",
    tasteRef: "T-23",
    summary: "Require .score(), .gate(), .require(), or .recordOnly() on every assertion in defineScoreEval.",
  }),
  Object.freeze({
    id: "assertion/score-in-pass-eval",
    defaultSeverity: "error",
    tasteRef: "T-23",
    summary: "Disallow .score() inside non-Score defineEval() definitions.",
  }),
  Object.freeze({
    id: "assertion/constant-check",
    defaultSeverity: "error",
    tasteRef: "T-9",
    summary: "Disallow .check(true, ...) and .check(false, ...) boolean literal checks.",
  }),
  Object.freeze({
    id: "assertion/map-value-is-defined",
    defaultSeverity: "error",
    tasteRef: "T-9",
    summary: "Disallow mapValue(..., isDefined()) because mapValue intercepts undefined/null first.",
  }),
  Object.freeze({
    id: "assertion/missing-data-zero-fallback",
    defaultSeverity: "error",
    tasteRef: "T-9",
    summary: "Disallow replacing missing usage, token, or cost data with 0 via ?? 0 or || 0.",
  }),
  Object.freeze({
    id: "assertion/missing-evidence-coercion",
    defaultSeverity: "warning",
    tasteRef: "T-9",
    summary: "Avoid coercing missing evidence into sentinel values such as 0, false, or empty strings.",
  }),
  Object.freeze({
    id: "assertion/nullable-equals-expected",
    defaultSeverity: "warning",
    tasteRef: "T-9",
    summary: "Guard optional-chain expected values in equals(foo?.bar) with isDefined() or an explicit fallback.",
  }),
  Object.freeze({
    id: "assertion/conditional-registration",
    defaultSeverity: "warning",
    tasteRef: "T-7",
    summary: "Keep scored and gated assertion slots unconditional with matching labels across branches.",
  }),
  Object.freeze({
    id: "assertion/dynamic-label",
    defaultSeverity: "warning",
    tasteRef: "T-12",
    summary: "Keep .label() text static instead of interpolating runtime expressions or ternaries.",
  }),
  Object.freeze({
    id: "assertion/dynamic-score-weight",
    defaultSeverity: "warning",
    tasteRef: "T-7",
    summary: "Keep .score() and t.score() weights static instead of computing them conditionally.",
  }),
  Object.freeze({
    id: "assertion/dynamic-grade-criteria",
    defaultSeverity: "warning",
    tasteRef: "T-11",
    summary: "Keep .judge() and .grade() criteria static instead of branching with ternaries.",
  }),
  Object.freeze({
    id: "assertion/judge-evidence-partial-coverage",
    defaultSeverity: "error",
    tasteRef: "T-9",
    summary:
      "Disallow judge(..., { evidence }) in an eval whose imported adapter declares partial or unavailable evidenceCoverage.",
  }),
  Object.freeze({
    id: "eval/missing-default-export",
    defaultSeverity: "error",
    tasteRef: "T-13",
    summary: "Require a default export in eval entry files so discovery loads the eval definition.",
  }),
  Object.freeze({
    id: "eval/unchecked-sandbox-setup",
    defaultSeverity: "warning",
    tasteRef: "T-8",
    summary:
      "Check exit codes or use runShellOrThrow()/runCommandOrThrow() instead of discarding runShell/runCommand results.",
  }),
  Object.freeze({
    id: "config/judge-missing-context-window",
    defaultSeverity: "warning",
    tasteRef: "T-13",
    summary: "Declare contextWindow on OpenAIProvider({ baseUrl }) so custom endpoints budget judge material safely.",
  }),
  Object.freeze({
    id: "config/non-declarative-env-load",
    defaultSeverity: "warning",
    tasteRef: "T-13",
    summary: "Avoid top-level loadEnvFile()/process.loadEnvFile() side effects in niceeval.config.ts.",
  }),
  Object.freeze({
    id: "config/hardcoded-remote-url",
    defaultSeverity: "warning",
    tasteRef: "T-13",
    summary: "Read Remote({ url }) from an environment variable instead of hardcoding a non-localhost URL.",
  }),
  Object.freeze({
    id: "sandbox/compose-unsafe-config",
    defaultSeverity: "error",
    tasteRef: "T-10",
    summary:
      "Disallow fixed container_name or root bind mounts that expose sibling tests/ or solution.sh in Compose files.",
  }),
  Object.freeze({
    id: "sandbox/compose-fixed-host-port",
    defaultSeverity: "warning",
    tasteRef: "T-11",
    summary: "Avoid fixed HOST:CONTAINER port bindings in Compose files so parallel attempts do not collide.",
  }),
  Object.freeze({
    id: "sandbox/setup-in-test",
    defaultSeverity: "warning",
    tasteRef: "T-36",
    summary: "Move pre-send repository cloning and package installation from test(t) into sandboxLayer().before().",
  }),
  Object.freeze({
    id: "security/secret-env-in-prompt-or-layer",
    defaultSeverity: "error",
    tasteRef: "T-10",
    summary: "Disallow interpolating secret process.env values into prompts, user facts, written files, or shell text.",
  }),
  Object.freeze({
    id: "experiment/duplicate-config",
    defaultSeverity: "warning",
    tasteRef: "T-13",
    summary: "Flag distinct Experiments whose normalized executable AST is identical after stripping metadata.",
  }),
  Object.freeze({
    id: "experiment/mixed-evaluation-kind",
    defaultSeverity: "error",
    tasteRef: "T-13",
    summary: "Disallow mixing pass (defineEval) and score (defineScoreEval) evals in an eval group or experiment.",
  }),
  Object.freeze({
    id: "experiment/timeout-truncates-eval",
    defaultSeverity: "warning",
    tasteRef: "T-7",
    summary: "Flag experiments whose static timeoutMs is shorter than a selected eval's static timeoutMs.",
  }),
  Object.freeze({
    id: "taste/manual-collection-count",
    defaultSeverity: "warning",
    tasteRef: "T-17",
    summary: "Prefer countWhere()/filterWhere() over .check(items.filter(...).length, ...).",
  }),
  Object.freeze({
    id: "taste/boolean-collapsed-check",
    defaultSeverity: "warning",
    tasteRef: "T-9",
    summary:
      "Pass observed values to structured matchers instead of collapsing comparisons to booleans, boolean arrays, or 0/1 scores.",
  }),
  Object.freeze({
    id: "taste/constant-subject",
    defaultSeverity: "warning",
    tasteRef: "T-9",
    summary: "Check an observed collection instead of a static array literal of expected values declared in the file.",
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
    summary:
      'Prefer t.send(prompt, { user }) or t.user() over manual status === "waiting" loops or non-HITL .respond().',
  }),
  Object.freeze({
    id: "taste/judge-protocol-in-rubric",
    defaultSeverity: "warning",
    tasteRef: "T-39",
    summary:
      "Write judge rubrics as plain criteria without Y/N protocol instructions or prose 0-1 scales without anchors.",
  }),
  Object.freeze({
    id: "taste/judge-truncated-or-filtered-material",
    defaultSeverity: "warning",
    tasteRef: "T-9",
    summary: "Avoid .slice() or filtering speeches/messages/events before passing material to judge() or grade().",
  }),
  Object.freeze({
    id: "taste/single-item-grade-checklist",
    defaultSeverity: "warning",
    tasteRef: "T-39",
    summary: "Use .judge(criterion) instead of a single-item .grade([item]) checklist.",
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
    id: "taste/hidden-assertion-helper",
    defaultSeverity: "warning",
    tasteRef: "T-26",
    summary:
      "Keep .check(value, match), .require(value, match), .score(), .gate(), .judge(), and .grade() in eval files rather than shared helpers.",
  }),
  Object.freeze({
    id: "taste/private-store-access",
    defaultSeverity: "warning",
    tasteRef: "T-33",
    summary: "Use public niceeval show/view commands instead of reading .niceeval/ files directly in helpers.",
  }),
  Object.freeze({
    id: "taste/agent-judge-warmup-chat",
    defaultSeverity: "warning",
    tasteRef: "T-38",
    summary:
      "Pass context via defineJudgeAgent/session instructions instead of calling .chat() warmup turns in test(t).",
  }),
  Object.freeze({
    id: "taste/dynamic-agent-judge-instructions",
    defaultSeverity: "warning",
    tasteRef: "T-38",
    summary: "Keep reviewer(..., { instructions }) static and pass runtime values in context instead.",
  }),
  Object.freeze({
    id: "assertion/answer-in-prompt",
    defaultSeverity: "warning",
    tasteRef: "T-27",
    summary: "A reply check looks for text that the same Turn's prompt already contains.",
  }),
  Object.freeze({
    id: "eval/no-checks",
    defaultSeverity: "warning",
    tasteRef: "T-13",
    summary: "An Eval whose test(t) has no check passes every Attempt that runs to the end.",
  }),
  Object.freeze({
    id: "assertion/duplicate-label",
    defaultSeverity: "warning",
    tasteRef: "T-12",
    summary: "Two checks in one Eval share the same group and static label.",
  }),
  Object.freeze({
    id: "sandbox/multi-step-setup",
    defaultSeverity: "warning",
    tasteRef: "T-36",
    summary: "One setup script packs several slow steps that should each be a .before(...).",
  }),
  Object.freeze({
    id: "taste/long-send-prompt",
    defaultSeverity: "warning",
    tasteRef: "T-27",
    summary:
      "Warn when a static t.send() prompt exceeds 15 word-equivalent units (~15 words / ~30 CJK chars), which often signals spec packing or answer leakage.",
  }),
  Object.freeze({
    id: "taste/non-inline-prompt",
    defaultSeverity: "warning",
    tasteRef: "T-26",
    summary:
      "Inline prompts at t.send() instead of pulling from imported prompt dictionaries or long/multiline top-level constants.",
  }),
  Object.freeze({
    id: "taste/multi-eval-in-single-file",
    defaultSeverity: "warning",
    tasteRef: "T-26",
    summary:
      "Split multiple explicit defineEval()/defineScoreEval() definitions into one file per case instead of packing one file.",
  }),
  Object.freeze({
    id: "sandbox/cache-bypass",
    defaultSeverity: "warning",
    tasteRef: "T-5",
    summary:
      'Avoid hardcoding sandboxCache: { before: "bypass" } in source; pass --sandbox-before-cache bypass on the CLI instead.',
  }),
]);

/** Ordered list of all built-in NiceEval lint rule identifiers. */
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
