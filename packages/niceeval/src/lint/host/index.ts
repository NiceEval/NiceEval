// @concord-file
// @concord-implements docs/feature/lint/README.md
// @concord-implements docs/feature/lint/architecture.md

import { readFile, readdir } from "node:fs/promises";
import { basename, join, relative, resolve, sep } from "node:path";
import { Data, Effect } from "effect";
import { normalizeExternalCause, type ExternalCause } from "../../shared/external-cause.ts";
import { lintSourceFile, type LintFileKind } from "../ast-rules.ts";
import { compareDiagnostics, selectLintRules, type LintDiagnostic, type LintRuleId } from "../catalog.ts";
import { detectDuplicateExperiments } from "../duplicates.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", ".niceeval", "dist", ".next"]);

export interface LintRequest {
  readonly cwd: string;
  readonly targets: readonly string[];
  readonly rules: readonly string[] | undefined;
}

export interface LintSummary {
  readonly errors: number;
  readonly warnings: number;
}

export interface LintResult {
  readonly filesScanned: number;
  readonly rulesRun: readonly LintRuleId[];
  readonly summary: LintSummary;
  readonly diagnostics: readonly LintDiagnostic[];
}

export class LintError extends Data.TaggedError("LintError")<{
  readonly code: "unknown-rule" | "target-not-found" | "filesystem" | "discovery";
  readonly message: string;
  readonly unknownRules: readonly string[];
  readonly cause: ExternalCause | undefined;
}> {}

interface TargetFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly kind: LintFileKind;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function isMissingPath(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause.code === "ENOENT" || cause.code === "ENOTDIR")
  );
}

function isEvalFile(name: string): boolean {
  return name.endsWith(".eval.ts") || name.endsWith(".eval.tsx") || name === "eval.ts";
}

function isExperimentFile(name: string): boolean {
  return name.endsWith(".ts") && !name.endsWith(".d.ts");
}

function walkEntryFiles(
  dir: string,
  root: string,
  kind: LintFileKind,
  match: (name: string) => boolean,
): Effect.Effect<readonly TargetFile[], LintError> {
  const visit = (current: string, allowMissing: boolean): Effect.Effect<readonly TargetFile[], LintError> =>
    Effect.tryPromise({
      try: () => readdir(current, { withFileTypes: true }),
      catch: (cause) => cause,
    }).pipe(
      Effect.catch((cause) =>
        allowMissing && isMissingPath(cause)
          ? Effect.succeed(undefined)
          : Effect.fail(
              new LintError({
                code: "filesystem",
                message: `Unable to read directory ${toPosix(relative(root, current)) || "."}: ${
                  cause instanceof Error ? cause.message : String(cause)
                }`,
                unknownRules: [],
                cause: normalizeExternalCause(cause),
              }),
            ),
      ),
      Effect.flatMap((entries) => {
        if (entries === undefined) return Effect.succeed([] as readonly TargetFile[]);
        const sorted = [...entries].toSorted((a, b) => a.name.localeCompare(b.name));
        return Effect.forEach(
          sorted,
          (entry) => {
            if (entry.isDirectory()) {
              if (SKIP_DIRS.has(entry.name)) return Effect.succeed([] as readonly TargetFile[]);
              return visit(join(current, entry.name), false);
            }
            if (!entry.isFile() || !match(entry.name)) return Effect.succeed([] as readonly TargetFile[]);
            const absolutePath = join(current, entry.name);
            return Effect.succeed([
              {
                absolutePath,
                relativePath: toPosix(relative(root, absolutePath)),
                kind,
              },
            ]);
          },
          { concurrency: 1 },
        ).pipe(Effect.map((nested) => nested.flat()));
      }),
    );

  return visit(dir, true);
}

function normalizeTargetSelector(cwd: string, raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("/")) {
    return toPosix(relative(cwd, resolve(trimmed)));
  }
  return toPosix(trimmed).replace(/^\.\//u, "").replace(/\/+$/u, "");
}

function matchesTarget(file: TargetFile, normalizedTarget: string): boolean {
  if (normalizedTarget === "" || normalizedTarget === ".") return true;
  if (file.relativePath === normalizedTarget) return true;
  if (file.relativePath.startsWith(`${normalizedTarget}/`)) return true;
  if (file.relativePath.startsWith(normalizedTarget)) return true;
  const withoutRoot = file.relativePath.replace(/^(?:evals|experiments)\//u, "");
  return (
    withoutRoot === normalizedTarget ||
    withoutRoot.startsWith(`${normalizedTarget}/`) ||
    withoutRoot.startsWith(normalizedTarget) ||
    basename(file.relativePath) === normalizedTarget
  );
}

/** Runs static AST taste rules and optional cross-experiment duplicate detection without side effects. */
function lint(input: LintRequest): Effect.Effect<LintResult, LintError> {
  return Effect.gen(function* () {
    const selection = selectLintRules(input.rules);
    if (!selection.ok) {
      return yield* Effect.fail(
        new LintError({
          code: "unknown-rule",
          message: `Unknown lint rule: ${selection.unknown.join(", ")}.`,
          unknownRules: selection.unknown,
          cause: undefined,
        }),
      );
    }

    const cwd = resolve(input.cwd);
    const enabledRules = new Set<LintRuleId>(selection.rules);
    const [evalFiles, experimentFiles] = yield* Effect.all([
      walkEntryFiles(join(cwd, "evals"), cwd, "eval", isEvalFile),
      walkEntryFiles(join(cwd, "experiments"), cwd, "experiment", isExperimentFile),
    ]);

    const allFiles = [...evalFiles, ...experimentFiles].toSorted((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    let selectedFiles = allFiles;
    if (input.targets.length > 0) {
      const normalizedTargets = input.targets.map((target) => ({
        raw: target,
        normalized: normalizeTargetSelector(cwd, target),
      }));
      const matchedSet = new Set<string>();
      const unmatched: string[] = [];
      for (const target of normalizedTargets) {
        const hits = allFiles.filter((file) => matchesTarget(file, target.normalized));
        if (hits.length === 0) unmatched.push(target.raw);
        for (const hit of hits) matchedSet.add(hit.relativePath);
      }
      if (unmatched.length > 0) {
        return yield* Effect.fail(
          new LintError({
            code: "target-not-found",
            message: `No eval or experiment files matched target: ${unmatched.join(", ")}.`,
            unknownRules: [],
            cause: undefined,
          }),
        );
      }
      selectedFiles = allFiles.filter((file) => matchedSet.has(file.relativePath));
    }

    const diagnostics: LintDiagnostic[] = [];
    for (const file of selectedFiles) {
      const source = yield* Effect.tryPromise({
        try: () => readFile(file.absolutePath, "utf8"),
        catch: (cause) =>
          new LintError({
            code: "filesystem",
            message: `Unable to read ${file.relativePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
            unknownRules: [],
            cause: normalizeExternalCause(cause),
          }),
      });
      diagnostics.push(
        ...lintSourceFile({
          file: file.relativePath,
          kind: file.kind,
          source,
          enabledRules,
        }),
      );
    }

    const selectedExperiments = selectedFiles.filter((file) => file.kind === "experiment");
    const onlyDuplicateRule = enabledRules.size === 1 && enabledRules.has("experiment/duplicate-config");
    if (
      enabledRules.has("experiment/duplicate-config") &&
      experimentFiles.length >= 2 &&
      selectedExperiments.length > 0
    ) {
      const filterFiles =
        input.targets.length > 0 ? new Set(selectedExperiments.map((file) => file.relativePath)) : undefined;
      const duplicateDiagnostics = yield* detectDuplicateExperiments({ cwd, filterFiles }).pipe(
        Effect.catch((cause) =>
          onlyDuplicateRule
            ? Effect.fail(
                new LintError({
                  code: "discovery",
                  message: cause instanceof Error ? cause.message : String(cause),
                  unknownRules: [],
                  cause: normalizeExternalCause(cause),
                }),
              )
            : Effect.succeed([] as readonly LintDiagnostic[]),
        ),
      );
      diagnostics.push(...duplicateDiagnostics);
    }

    const sorted = diagnostics.toSorted(compareDiagnostics);
    let errors = 0;
    let warnings = 0;
    for (const item of sorted) {
      if (item.severity === "error") errors++;
      else warnings++;
    }

    return {
      filesScanned: selectedFiles.length,
      rulesRun: selection.rules,
      summary: { errors, warnings },
      diagnostics: sorted,
    };
  });
}

/** Lint host is a closed operation; CLI consumers receive structured diagnostics only. */
export const lintHost = Object.freeze({ lint });
