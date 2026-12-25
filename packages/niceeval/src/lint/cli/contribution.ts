// @concord-file
// @concord-implements docs/feature/lint/cli.md

import { Effect } from "effect";
import { CliArguments, CliInvocationFacts, CliOutput, type CliOptionDefinition } from "../../cli/application.ts";
import type { CliCommandContribution, CliFeatureError } from "../../cli/contribution.ts";
import { externalCliFailure } from "../../cli/feature-failure.ts";
import type { ExternalCause } from "../../shared/external-cause.ts";
import { LINT_RULES, type LintDiagnostic } from "../catalog.ts";
import { LintError, lintHost, type LintResult } from "../host/index.ts";

export const LINT_CLI_OPTIONS = Object.freeze({
  rule: Object.freeze({
    type: "string",
    multiple: true,
    help: Object.freeze({
      summary: "Run only the named lint rule (repeatable).",
      visibility: "public",
    }),
  }),
  strict: Object.freeze({
    type: "boolean",
    help: Object.freeze({
      summary: "Exit with code 1 when warnings are reported.",
      visibility: "public",
    }),
  }),
  json: Object.freeze({
    type: "boolean",
    help: Object.freeze({
      summary: "Emit a single structured JSON document to stdout.",
      visibility: "public",
    }),
  }),
  help: Object.freeze({
    type: "boolean",
    short: "h",
    help: Object.freeze({
      summary: "Show lint command help and built-in rules.",
      visibility: "public",
    }),
  }),
} satisfies Readonly<Record<string, CliOptionDefinition>>);

function renderRuleIndex(): string {
  const idWidth = Math.max(...LINT_RULES.map((rule) => rule.id.length));
  return LINT_RULES.map(
    (rule) =>
      `  ${rule.id.padEnd(idWidth)}  ${rule.defaultSeverity.padEnd(7)}  ${rule.tasteRef.padEnd(4)}  ${rule.summary}`,
  ).join("\n");
}

const LINT_HELP = `niceeval lint — lint evals and experiments for NiceEval taste

Usage:
  niceeval lint [<target>...] [--rule <rule-id>...] [--strict] [--json]

Options:
  --rule <rule-id>  Run only the named lint rule (repeatable)
  --strict          Exit with code 1 when warnings are reported
  --json            Emit a single structured JSON document to stdout
  -h, --help        Show lint command help and built-in rules

Built-in rules:
${renderRuleIndex()}

Inline suppressions:
  // niceeval-lint-disable-next-line [<rule-id>...]
  // niceeval-lint-disable-file [<rule-id>...]
`;

function failure(operation: string, cause: unknown, display?: string, exitCode = 1): CliFeatureError<ExternalCause> {
  return externalCliFailure(cause, {
    feature: "lint",
    operation,
    exitCode,
    display,
  });
}

function writeStdout(text: string): Effect.Effect<void, CliFeatureError<ExternalCause>, CliOutput> {
  return Effect.flatMap(CliOutput, (output) => output.writeStdout(text)).pipe(
    Effect.mapError((cause) => failure("write lint output", cause)),
  );
}

function renderHumanResult(result: LintResult): string {
  if (result.diagnostics.length === 0) {
    return `Lint clean: ${result.filesScanned} files scanned, ${result.rulesRun.length} rules checked, 0 errors, 0 warnings.\n`;
  }

  const byFile = new Map<string, LintDiagnostic[]>();
  for (const item of result.diagnostics) {
    const group = byFile.get(item.file) ?? [];
    group.push(item);
    byFile.set(item.file, group);
  }

  const lines: string[] = [];
  for (const [file, items] of byFile) {
    lines.push(file);
    const locWidth = Math.max(...items.map((item) => `${item.line}:${item.column}`.length));
    const ruleWidth = Math.max(...items.map((item) => item.ruleId.length));
    for (const item of items) {
      const loc = `${item.line}:${item.column}`.padEnd(locWidth);
      const sev = item.severity.padEnd(7);
      const rule = item.ruleId.padEnd(ruleWidth);
      lines.push(`  ${loc}  ${sev}  ${rule}  ${item.message}`);
      lines.push(`  ${" ".repeat(locWidth)}  ${" ".repeat(7)}  Suggestion: ${item.suggestion}`);
    }
    lines.push("");
  }

  lines.push(
    `Lint summary: ${result.filesScanned} files scanned, ${result.summary.errors} errors, ${result.summary.warnings} warnings.`,
  );
  return `${lines.join("\n")}\n`;
}

function formatLintError(error: LintError): string {
  if (error.code === "unknown-rule") {
    const valid = LINT_RULES.map((rule) => `  ${rule.id}`).join("\n");
    return `niceeval error: ${error.message}\nAvailable rules:\n${valid}\n`;
  }
  return `niceeval error: ${error.message}\n`;
}

export const lintCliCommand: CliCommandContribution<
  CliArguments | CliInvocationFacts | CliOutput,
  CliFeatureError<ExternalCause>
> = Object.freeze({
  name: "lint",
  summary: "lint evals and experiments for NiceEval taste",
  options: LINT_CLI_OPTIONS,
  run: (argv: readonly string[]) =>
    Effect.gen(function* () {
      const parser = yield* CliArguments;
      const parsed = yield* Effect.try({
        try: () => parser.parse(argv, LINT_CLI_OPTIONS),
        catch: (cause) => failure("parse lint command", cause),
      });
      if (parsed.values.help === true) {
        yield* writeStdout(LINT_HELP);
        return 0;
      }

      const rawRules = parsed.values.rule;
      const requestedRules = Array.isArray(rawRules)
        ? rawRules.filter((value): value is string => typeof value === "string")
        : typeof rawRules === "string"
          ? [rawRules]
          : undefined;

      const invocation = yield* CliInvocationFacts;
      const facts = yield* invocation.facts.pipe(Effect.mapError((cause) => failure("read invocation facts", cause)));
      const result = yield* lintHost
        .lint({
          cwd: facts.cwd,
          targets: parsed.positionals,
          rules: requestedRules,
        })
        .pipe(Effect.mapError((error) => failure("run lint", error, formatLintError(error))));

      if (parsed.values.json === true) {
        yield* writeStdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        yield* writeStdout(renderHumanResult(result));
      }

      const strict = parsed.values.strict === true;
      if (result.summary.errors > 0 || (strict && result.summary.warnings > 0)) {
        return 1;
      }
      return 0;
    }),
});
