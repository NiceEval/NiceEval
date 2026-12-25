// @concord-file
// @concord-implements docs/feature/experiments/cli/README.md#preflight

import type { LintDiagnostic } from "../../../lint/catalog.ts";
import { DiscoveryError } from "../../../runner/discover.ts";
import { PreflightError } from "../preflight.ts";
import type { ExperimentHostError } from "../types.ts";

/** One problem that stopped `exp` before it started; a problem without a source line has only a message. */
type PreflightDiagnostic = Partial<LintDiagnostic> & Pick<LintDiagnostic, "severity" | "message">;

/** The only stdout line of an `exp --json` whose plan failed. */
export function preflightFailedEvent(failure: ExperimentHostError | { readonly message: string }): {
  readonly event: "preflight-failed";
  readonly diagnostics: readonly PreflightDiagnostic[];
} {
  return { event: "preflight-failed", diagnostics: diagnosticsOf(failure) };
}

function diagnosticsOf(failure: ExperimentHostError | { readonly message: string }): readonly PreflightDiagnostic[] {
  const cause = "cause" in failure ? failure.cause : undefined;
  if (cause instanceof PreflightError) return cause.diagnostics;
  if (cause instanceof DiscoveryError && cause.issues.length > 0) {
    return cause.issues.map(({ file, message, actions }) => ({
      severity: "error",
      file,
      message,
      ...(actions.length === 0 ? {} : { suggestion: actions.join(" ") }),
    }));
  }
  return [{ severity: "error", message: failure.message.trim() }];
}

/** The human text of a failed static check, or `undefined` for any other failure. */
export function preflightText(failure: ExperimentHostError): string | undefined {
  if (!(failure.cause instanceof PreflightError)) return undefined;
  const lines = failure.cause.diagnostics.flatMap(({ file, line, column, ruleId, message, suggestion }) => [
    `  ${file}:${line}:${column}  ${ruleId}`,
    `    ${message}`,
    `    fix: ${suggestion}`,
  ]);
  return ["error (preflight-failed): nothing was started", ...lines, ""].join("\n");
}
