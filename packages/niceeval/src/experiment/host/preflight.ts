// @concord-file
// @concord-implements docs/feature/experiments/cli/README.md#preflight

import { isBuiltin } from "node:module";
import { relative } from "node:path";
import { Data, Effect } from "effect";
import { toPosix } from "../../lint/ast-utils.ts";
import { compareDiagnostics, type LintDiagnostic } from "../../lint/catalog.ts";
import { findCertainErrors } from "../../lint/certain-errors.ts";
import { evalModules, type EvalModuleProjection } from "../../runner/module-graph.ts";
import type { DiscoveredEval } from "../../runner/types.ts";

/** Selected Evals that would call the Agent and then end `errored` whatever it does. */
export class PreflightError extends Data.TaggedError("PreflightError")<{
  readonly code: "preflight-failed";
  readonly message: string;
  readonly diagnostics: readonly LintDiagnostic[];
}> {}

/** Checks the entry file of each selected Eval once and fails with every problem found. */
export function preflightEvals(
  cwd: string,
  evals: readonly DiscoveredEval[],
  selectedEvalIds: ReadonlySet<string>,
): Effect.Effect<void, PreflightError> {
  return Effect.suspend(() => {
    const byEntry = new Map(
      evals.filter(({ id }) => selectedEvalIds.has(id)).map((definition) => [definition.sourcePath, definition]),
    );
    const diagnostics = [...byEntry].flatMap(([absolutePath, definition]) => {
      const modules = evalModules(definition);
      const entry = modules?.modules.find(({ path }) => path === (modules.entry ?? modules.modules[0]?.path));
      if (modules === undefined || entry === undefined) return [];
      return findCertainErrors({
        absolutePath,
        file: toPosix(relative(cwd, absolutePath)),
        source: entry.source,
        helpersMaySkip: helpersMaySkip(modules),
      });
    });
    if (diagnostics.length === 0) return Effect.void;
    diagnostics.sort(compareDiagnostics);
    return Effect.fail(
      new PreflightError({
        code: "preflight-failed",
        message: diagnostics
          .map(({ file, line, column, ruleId, message }) => `${file}:${line}:${column} ${ruleId}: ${message}`)
          .join("\n"),
        diagnostics,
      }),
    );
  });
}

/** Looks for the word in every project module the Eval loads; code outside the project is not visible here. */
function helpersMaySkip({ modules, unresolved }: EvalModuleProjection): boolean {
  return (
    unresolved.length > 0 ||
    modules.some(
      ({ source, edges }) =>
        /\bskip\b/u.test(source) ||
        edges.some(({ path, specifier }) => path === undefined && !isBuiltin(specifier) && !isNiceEval(specifier)),
    )
  );
}

const isNiceEval = (specifier: string): boolean => specifier === "niceeval" || specifier.startsWith("niceeval/");
