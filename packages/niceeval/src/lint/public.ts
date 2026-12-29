// @concord-file
// @concord-implements docs/feature/lint/README.md
// @concord-implements docs/feature/lint/architecture.md

import { Effect } from "effect";
import { lintHost, type LintResult } from "./host/index.ts";

/** Options for programmatically linting a NiceEval project without spawning the CLI. */
export interface LintProjectOptions {
  /** Working directory of the NiceEval project to scan. */
  readonly cwd: string;
  /** Optional file paths, directories, or entry names to restrict diagnostics to. */
  readonly targets?: readonly string[] | undefined;
  /** Optional subset of built-in lint rule IDs to execute; omit to run all built-in rules. */
  readonly rules?: readonly string[] | undefined;
}

/**
 * Runs NiceEval static lint rules against a project directory and resolves with structured diagnostics.
 * Rejects with {@link LintError} on unknown rules, unmatched targets, or filesystem errors.
 */
export function lintProject(options: LintProjectOptions): Promise<LintResult> {
  return Effect.runPromise(
    lintHost.lint({
      cwd: options.cwd,
      targets: options.targets ?? [],
      rules: options.rules,
    }),
  );
}

export { LINT_RULES, LINT_RULE_IDS } from "./catalog.ts";
export type { LintDiagnostic, LintRuleId, LintRuleMeta, LintSeverity } from "./catalog.ts";
export { LintError } from "./host/index.ts";
export type { LintResult, LintSummary } from "./host/index.ts";
