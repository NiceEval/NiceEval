// @concord-file
// @concord-implements docs/feature/lint/README.md
// @concord-implements docs/feature/lint/architecture.md

import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Data, Effect } from "effect";
import { parseDeclaredId } from "../../runner/definition-id.ts";
import { folderEntryBaseId } from "../../runner/eval-source.ts";
import { SourceParseError, type SourceComment, type SyntaxNode } from "../../runner/source-normalization.ts";
import { normalizeExternalCause, type ExternalCause } from "../../shared/external-cause.ts";
import { lintSourceFile, type LintFileKind } from "../ast-rules.ts";
import { hasDefaultExport, parseLintSource, toPosix } from "../ast-utils.ts";
import { compareDiagnostics, selectLintRules, type LintDiagnostic, type LintRuleId } from "../catalog.ts";
import { lintReferencedComposeFiles, type ComposeReferenceSource } from "../compose.ts";
import {
  lintCrossFileRules,
  type ParsedEvalEntry,
  type ParsedEvalGroupEntry,
  type ParsedExperimentMetaEntry,
  type ParsedHelperEntry,
} from "../cross-file.ts";
import { detectDuplicateExperiments, type ParsedExperimentEntry } from "../duplicates.ts";
import { parseSuppressions, type SuppressionIndex } from "../suppressions.ts";
import { lintWrappedDefinitions, type DefinitionEntry } from "../wrapped-definitions.ts";

const SKIP_DIRS = new Set(["node_modules", "dist"]);
const HELPER_SKIP_SUBDIRS = new Set(["fixtures", "fixture", "tests", "__tests__"]);
const LOCAL_HELPER_ROOTS = ["adapter", "adapters", "agents"] as const;

export interface LintRequest {
  readonly cwd: string;
  readonly targets: readonly string[];
  readonly rules: readonly string[] | undefined;
}

/** Aggregate counts of errors and warnings returned by a lint run. */
export interface LintSummary {
  readonly errors: number;
  readonly warnings: number;
}

/** Structured outcome returned by linting a NiceEval project. */
export interface LintResult {
  readonly filesScanned: number;
  readonly rulesRun: readonly LintRuleId[];
  readonly summary: LintSummary;
  readonly diagnostics: readonly LintDiagnostic[];
}

/** Error raised when linting fails due to unknown rules, missing targets, or filesystem issues. */
export class LintError extends Data.TaggedError("LintError")<{
  readonly code: "unknown-rule" | "target-not-found" | "filesystem" | "discovery";
  readonly message: string;
  readonly unknownRules: readonly string[];
  readonly cause: ExternalCause | undefined;
}> {}

interface TargetFile {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly projectRelativePath: string;
  readonly kind: LintFileKind;
}

type LoadedFile =
  | {
      readonly ok: true;
      readonly file: TargetFile;
      readonly source: string;
      readonly program: SyntaxNode;
      readonly comments: readonly SourceComment[];
      readonly suppressions: SuppressionIndex;
    }
  | {
      readonly ok: false;
      readonly file: TargetFile;
      readonly source: string;
      readonly parseError: SourceParseError;
    };

function isMissingPath(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause.code === "ENOENT" || cause.code === "ENOTDIR")
  );
}

function isSkippedDirName(name: string): boolean {
  return name.startsWith(".") || SKIP_DIRS.has(name);
}

function isFolderEvalName(name: string): boolean {
  return name === "eval.ts" || name === "eval.tsx";
}

function isFileEvalName(name: string): boolean {
  return name.endsWith(".eval.ts") || name.endsWith(".eval.tsx");
}

function isEvalEntryName(name: string): boolean {
  return isFileEvalName(name) || isFolderEvalName(name);
}

function isTestFileName(name: string): boolean {
  return (
    name.endsWith(".test.ts") || name.endsWith(".test.tsx") || name.endsWith(".spec.ts") || name.endsWith(".spec.tsx")
  );
}

function isExperimentCandidateName(name: string): boolean {
  return name.endsWith(".ts") && !name.endsWith(".d.ts") && !isTestFileName(name);
}

function isHelperTsFileName(name: string): boolean {
  return (name.endsWith(".ts") || name.endsWith(".tsx")) && !name.endsWith(".d.ts") && !isTestFileName(name);
}

function statKind(path: string): Effect.Effect<"file" | "dir" | "missing", LintError> {
  return Effect.tryPromise({
    try: () => stat(path),
    catch: (cause) => cause,
  }).pipe(
    Effect.map((info) =>
      info.isDirectory() ? ("dir" as const) : info.isFile() ? ("file" as const) : ("missing" as const),
    ),
    Effect.catch((cause) =>
      isMissingPath(cause)
        ? Effect.succeed("missing" as const)
        : Effect.fail(
            new LintError({
              code: "filesystem",
              message: `Unable to inspect ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
              unknownRules: [],
              cause: normalizeExternalCause(cause),
            }),
          ),
    ),
  );
}

/**
 * Resolves the NiceEval project root from `cwd`. When `cwd` has no top-level
 * `experiments/` and no direct eval entries under `evals/`, but
 * `evals/niceeval.config.ts` exists (nested eval workspace layout), treats
 * `join(cwd, "evals")` as the project root while keeping all reported paths
 * relative to the original `cwd`.
 */
function resolveProjectRoot(cwd: string): Effect.Effect<string, LintError> {
  return Effect.gen(function* () {
    const [experimentsKind, nestedConfigKind, topEvalsKind] = yield* Effect.all([
      statKind(join(cwd, "experiments")),
      statKind(join(cwd, "evals", "niceeval.config.ts")),
      statKind(join(cwd, "evals")),
    ]);

    if (experimentsKind === "dir" || nestedConfigKind !== "file") {
      return cwd;
    }

    if (topEvalsKind === "dir") {
      const topEntries = yield* Effect.tryPromise({
        try: () => readdir(join(cwd, "evals"), { withFileTypes: true }),
        catch: (cause) =>
          new LintError({
            code: "filesystem",
            message: `Unable to read directory evals: ${cause instanceof Error ? cause.message : String(cause)}`,
            unknownRules: [],
            cause: normalizeExternalCause(cause),
          }),
      });
      const hasDirectEvalEntry = topEntries.some(
        (entry) => entry.isFile() && (isEvalEntryName(entry.name) || entry.name === "eval-group.ts"),
      );
      if (hasDirectEvalEntry) return cwd;
    }

    return join(cwd, "evals");
  });
}

function readDirEntries(
  current: string,
  cwd: string,
  allowMissing: boolean,
): Effect.Effect<readonly import("node:fs").Dirent[] | undefined, LintError> {
  return Effect.tryPromise({
    try: () => readdir(current, { withFileTypes: true }),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      allowMissing && isMissingPath(cause)
        ? Effect.succeed(undefined)
        : Effect.fail(
            new LintError({
              code: "filesystem",
              message: `Unable to read directory ${toPosix(relative(cwd, current)) || "."}: ${
                cause instanceof Error ? cause.message : String(cause)
              }`,
              unknownRules: [],
              cause: normalizeExternalCause(cause),
            }),
          ),
    ),
    Effect.map((entries) =>
      entries === undefined ? undefined : [...entries].toSorted((a, b) => a.name.localeCompare(b.name)),
    ),
  );
}

function walkEvalsDirectory(
  evalsDir: string,
  cwd: string,
  projectRoot: string,
): Effect.Effect<readonly TargetFile[], LintError> {
  const visit = (
    current: string,
    allowMissing: boolean,
    insideNonHelperSubdir: boolean,
  ): Effect.Effect<readonly TargetFile[], LintError> =>
    readDirEntries(current, cwd, allowMissing).pipe(
      Effect.flatMap((entries) => {
        if (entries === undefined) return Effect.succeed([] as readonly TargetFile[]);
        const isCaseDir = entries.some((entry) => entry.isFile() && isFolderEvalName(entry.name));
        return Effect.forEach(
          entries,
          (entry) => {
            const fullPath = join(current, entry.name);
            if (entry.isDirectory()) {
              if (isSkippedDirName(entry.name) || isCaseDir) {
                return Effect.succeed([] as readonly TargetFile[]);
              }
              return visit(fullPath, false, insideNonHelperSubdir || HELPER_SKIP_SUBDIRS.has(entry.name));
            }
            if (!entry.isFile()) return Effect.succeed([] as readonly TargetFile[]);

            let kind: LintFileKind | undefined;
            if (entry.name === "eval-group.ts") {
              kind = "eval-group";
            } else if (isEvalEntryName(entry.name)) {
              kind = "eval";
            } else if (!insideNonHelperSubdir && isHelperTsFileName(entry.name)) {
              kind = "helper";
            }

            if (kind === undefined) return Effect.succeed([] as readonly TargetFile[]);
            return Effect.succeed([
              {
                absolutePath: fullPath,
                relativePath: toPosix(relative(cwd, fullPath)),
                projectRelativePath: toPosix(relative(projectRoot, fullPath)),
                kind,
              },
            ]);
          },
          { concurrency: 1 },
        ).pipe(Effect.map((nested) => nested.flat()));
      }),
    );

  return visit(evalsDir, true, false);
}

function walkTypedDirectory(
  dir: string,
  cwd: string,
  projectRoot: string,
  kind: LintFileKind,
  match: (name: string) => boolean,
  skipHelperSubdirs: boolean,
): Effect.Effect<readonly TargetFile[], LintError> {
  const visit = (current: string, allowMissing: boolean): Effect.Effect<readonly TargetFile[], LintError> =>
    readDirEntries(current, cwd, allowMissing).pipe(
      Effect.flatMap((entries) => {
        if (entries === undefined) return Effect.succeed([] as readonly TargetFile[]);
        return Effect.forEach(
          entries,
          (entry) => {
            const fullPath = join(current, entry.name);
            if (entry.isDirectory()) {
              if (isSkippedDirName(entry.name) || (skipHelperSubdirs && HELPER_SKIP_SUBDIRS.has(entry.name))) {
                return Effect.succeed([] as readonly TargetFile[]);
              }
              return visit(fullPath, false);
            }
            if (!entry.isFile() || !match(entry.name)) return Effect.succeed([] as readonly TargetFile[]);
            return Effect.succeed([
              {
                absolutePath: fullPath,
                relativePath: toPosix(relative(cwd, fullPath)),
                projectRelativePath: toPosix(relative(projectRoot, fullPath)),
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

function loadAndParseFile(file: TargetFile): Effect.Effect<LoadedFile, LintError> {
  return Effect.tryPromise({
    try: () => readFile(file.absolutePath, "utf8"),
    catch: (cause) =>
      new LintError({
        code: "filesystem",
        message: `Unable to read ${file.relativePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        unknownRules: [],
        cause: normalizeExternalCause(cause),
      }),
  }).pipe(
    Effect.map((source): LoadedFile => {
      try {
        const parsed = parseLintSource(file.absolutePath, source);
        const suppressions = parseSuppressions(source, parsed.comments);
        return {
          ok: true,
          file,
          source,
          program: parsed.program,
          comments: parsed.comments,
          suppressions,
        };
      } catch (error) {
        if (error instanceof SourceParseError) {
          return {
            ok: false,
            file,
            source,
            parseError: error,
          };
        }
        throw error;
      }
    }),
  );
}

function deriveEvalId(evalsDir: string, absolutePath: string, program: SyntaxNode): string {
  try {
    const declared = parseDeclaredId(program);
    if (declared !== undefined) return declared.id;
  } catch {
    // Fall back to path-derived ID when declared ID is malformed.
  }
  const name = basename(absolutePath);
  if (isFolderEvalName(name)) {
    const relDir = toPosix(relative(evalsDir, dirname(absolutePath)));
    return folderEntryBaseId(relDir === "" ? "." : relDir);
  }
  return toPosix(relative(evalsDir, absolutePath)).replace(/\.eval\.tsx?$/u, "");
}

function deriveExperimentId(experimentsDir: string, absolutePath: string, program: SyntaxNode): string {
  try {
    const declared = parseDeclaredId(program);
    if (declared !== undefined) return declared.id;
  } catch {
    // Fall back to path-derived ID when declared ID is malformed.
  }
  return toPosix(relative(experimentsDir, absolutePath))
    .replace(/\.ts$/u, "")
    .replace(/\.experiment$/u, "");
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
  const candidates = [
    file.relativePath,
    file.projectRelativePath,
    file.projectRelativePath.replace(/^(?:evals|experiments)\//u, ""),
  ];
  for (const candidate of candidates) {
    if (candidate === normalizedTarget) return true;
    if (candidate.startsWith(`${normalizedTarget}/`)) return true;
    if (candidate.startsWith(normalizedTarget)) return true;
  }
  return basename(file.relativePath) === normalizedTarget;
}

/** Runs static AST taste rules, YAML compose checks, and cross-file analysis without side effects. */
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
    const projectRoot = yield* resolveProjectRoot(cwd);
    const enabledRules = new Set<LintRuleId>(selection.rules);
    const evalsDir = join(projectRoot, "evals");
    const experimentsDir = join(projectRoot, "experiments");
    const configPath = join(projectRoot, "niceeval.config.ts");

    const [evalTreeFiles, rawExperimentFiles, configKind, helperGroups] = yield* Effect.all([
      walkEvalsDirectory(evalsDir, cwd, projectRoot),
      walkTypedDirectory(experimentsDir, cwd, projectRoot, "experiment", isExperimentCandidateName, false),
      statKind(configPath),
      Effect.forEach(
        LOCAL_HELPER_ROOTS,
        (dirName) =>
          walkTypedDirectory(join(projectRoot, dirName), cwd, projectRoot, "helper", isHelperTsFileName, true),
        { concurrency: 1 },
      ),
    ]);

    const configFiles: readonly TargetFile[] =
      configKind === "file"
        ? [
            {
              absolutePath: configPath,
              relativePath: toPosix(relative(cwd, configPath)),
              projectRelativePath: toPosix(relative(projectRoot, configPath)),
              kind: "config",
            },
          ]
        : [];

    // Load experiments first so non-entry helper files under experiments/ (no default export) are skipped cleanly.
    const loadedExperimentsRaw = yield* Effect.forEach(rawExperimentFiles, loadAndParseFile, { concurrency: 1 });
    const loadedExperiments = loadedExperimentsRaw.filter((loaded) => !loaded.ok || hasDefaultExport(loaded.program));

    const otherTargets = [...configFiles, ...evalTreeFiles, ...helperGroups.flat()].toSorted((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );
    const loadedOthers = yield* Effect.forEach(otherTargets, loadAndParseFile, { concurrency: 1 });

    const allLoaded = [...loadedOthers, ...loadedExperiments].toSorted((a, b) =>
      a.file.relativePath.localeCompare(b.file.relativePath),
    );

    let selectedLoaded = allLoaded;
    if (input.targets.length > 0) {
      const normalizedTargets = input.targets.map((target) => ({
        raw: target,
        normalized: normalizeTargetSelector(cwd, target),
      }));
      const matchedSet = new Set<string>();
      const unmatched: string[] = [];
      for (const target of normalizedTargets) {
        const hits = allLoaded.filter((loaded) => matchesTarget(loaded.file, target.normalized));
        if (hits.length === 0) unmatched.push(target.raw);
        for (const hit of hits) matchedSet.add(hit.file.relativePath);
      }
      if (unmatched.length > 0) {
        return yield* Effect.fail(
          new LintError({
            code: "target-not-found",
            message: `No eval, experiment, config, or adapter files matched target: ${unmatched.join(", ")}.`,
            unknownRules: [],
            cause: undefined,
          }),
        );
      }
      selectedLoaded = allLoaded.filter((loaded) => matchedSet.has(loaded.file.relativePath));
    }

    const diagnostics: LintDiagnostic[] = [];

    // 1. Single-file AST rules
    for (const loaded of selectedLoaded) {
      if (!loaded.ok) {
        diagnostics.push({
          ruleId: "lint/parse-error",
          severity: "error",
          file: loaded.file.relativePath,
          line: loaded.parseError.line,
          column: loaded.parseError.column,
          message: `Syntax error while parsing file: ${loaded.parseError.message}`,
          suggestion: "Fix the syntax error before running niceeval lint.",
          tasteRef: "T-13",
        });
        continue;
      }
      diagnostics.push(
        ...lintSourceFile({
          file: loaded.file.relativePath,
          kind: loaded.file.kind,
          source: loaded.source,
          enabledRules,
          parsed: {
            program: loaded.program,
            suppressions: loaded.suppressions,
          },
        }),
      );
    }

    const filterFiles =
      input.targets.length > 0 ? new Set(selectedLoaded.map((loaded) => loaded.file.relativePath)) : undefined;

    // 2. Pure static AST duplicate experiment detection (zero dynamic import, zero network/fs side effects)
    const validExperiments: ParsedExperimentEntry[] = [];
    const validExperimentMetas: ParsedExperimentMetaEntry[] = [];
    for (const loaded of loadedExperiments) {
      if (!loaded.ok) continue;
      const experimentId = deriveExperimentId(experimentsDir, loaded.file.absolutePath, loaded.program);
      validExperiments.push({
        absolutePath: loaded.file.absolutePath,
        relativePath: loaded.file.relativePath,
        experimentId,
        source: loaded.source,
        program: loaded.program,
        comments: loaded.comments,
        suppressions: loaded.suppressions,
      });
      validExperimentMetas.push({
        absolutePath: loaded.file.absolutePath,
        relativePath: loaded.file.relativePath,
        experimentId,
        source: loaded.source,
        program: loaded.program,
        suppressions: loaded.suppressions,
      });
    }

    const selectedExperiments = selectedLoaded.filter((loaded) => loaded.file.kind === "experiment");
    if (
      enabledRules.has("experiment/duplicate-config") &&
      validExperiments.length >= 2 &&
      selectedExperiments.length > 0
    ) {
      diagnostics.push(
        ...detectDuplicateExperiments({
          projectRoot,
          experiments: validExperiments,
          filterFiles,
        }),
      );
    }

    // 3. Pure static cross-file rules (mixed evaluation kind, timeout truncation, evidence judge partial coverage)
    const validEvals: ParsedEvalEntry[] = [];
    const validEvalGroups: ParsedEvalGroupEntry[] = [];
    const validHelpers: ParsedHelperEntry[] = [];
    for (const loaded of loadedOthers) {
      if (!loaded.ok) continue;
      if (loaded.file.kind === "eval") {
        validEvals.push({
          absolutePath: loaded.file.absolutePath,
          relativePath: loaded.file.relativePath,
          evalId: deriveEvalId(evalsDir, loaded.file.absolutePath, loaded.program),
          source: loaded.source,
          program: loaded.program,
          suppressions: loaded.suppressions,
        });
      } else if (loaded.file.kind === "eval-group") {
        validEvalGroups.push({
          absolutePath: loaded.file.absolutePath,
          relativePath: loaded.file.relativePath,
          source: loaded.source,
          program: loaded.program,
          suppressions: loaded.suppressions,
        });
      } else if (loaded.file.kind === "helper") {
        validHelpers.push({
          absolutePath: loaded.file.absolutePath,
          relativePath: loaded.file.relativePath,
          source: loaded.source,
          program: loaded.program,
        });
      }
    }

    diagnostics.push(
      ...lintCrossFileRules({
        evals: validEvals,
        evalGroups: validEvalGroups,
        experiments: validExperimentMetas,
        helpers: validHelpers,
        enabledRules,
        filterFiles,
      }),
    );

    // 4. One report per definition factory, however many entry files call it
    if (enabledRules.has("taste/wrapped-definition")) {
      const definitions: DefinitionEntry[] = [];
      for (const loaded of selectedLoaded) {
        if (!loaded.ok) continue;
        const { kind, absolutePath, relativePath } = loaded.file;
        if (kind !== "eval" && kind !== "eval-group" && kind !== "experiment") continue;
        definitions.push({
          absolutePath,
          relativePath,
          kind,
          source: loaded.source,
          program: loaded.program,
          suppressions: loaded.suppressions,
        });
      }
      diagnostics.push(...lintWrappedDefinitions(definitions));
    }

    // 5. Pure static Docker Compose YAML checks for referenced compose files
    const composeSources: ComposeReferenceSource[] = [];
    for (const loaded of selectedLoaded) {
      if (!loaded.ok) continue;
      if (
        loaded.file.kind === "eval" ||
        loaded.file.kind === "eval-group" ||
        loaded.file.kind === "experiment" ||
        loaded.file.kind === "helper"
      ) {
        composeSources.push({
          absolutePath: loaded.file.absolutePath,
          relativePath: loaded.file.relativePath,
          source: loaded.source,
          program: loaded.program,
          suppressions: loaded.suppressions,
        });
      }
    }

    const composeDiagnostics = yield* lintReferencedComposeFiles({
      cwd,
      entries: composeSources,
      enabledRules,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new LintError({
            code: "filesystem",
            message: `Unable to inspect Docker Compose file: ${cause.message}`,
            unknownRules: [],
            cause: normalizeExternalCause(cause),
          }),
      ),
    );
    diagnostics.push(...composeDiagnostics);

    const sorted = diagnostics.toSorted(compareDiagnostics);
    let errors = 0;
    let warnings = 0;
    for (const item of sorted) {
      if (item.severity === "error") errors++;
      else warnings++;
    }

    return {
      filesScanned: selectedLoaded.length,
      rulesRun: selection.rules,
      summary: { errors, warnings },
      diagnostics: sorted,
    };
  });
}

/** Lint host is a closed operation; CLI consumers receive structured diagnostics only. */
export const lintHost = Object.freeze({ lint });
