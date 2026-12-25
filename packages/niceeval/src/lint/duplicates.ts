// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { readFile, realpath } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { Effect } from "effect";
import { adapterIdentity } from "../adapter.ts";
import { modelRolesToWire } from "../model-roles.ts";
import { parseDeclaredId } from "../runner/definition-id.ts";
import { discoverEvals, discoverExperiments, type DiscoveryError } from "../runner/discover.ts";
import { resolveExperimentEvals } from "../runner/eval-selection.ts";
import {
  normalizedSourceParts,
  parseSource,
  sourcePosition,
  syntaxNode,
  type SourceReplacement,
  type SyntaxNode,
} from "../runner/source-normalization.ts";
import { hashIdentityPayload } from "../runner/execution-identity.ts";
import { sandboxLayerDefinitionIdentity } from "../sandbox/link.ts";
import { compareDiagnostics, ruleMeta, type LintDiagnostic } from "./catalog.ts";
import { isSuppressed, parseSuppressions } from "./suppressions.ts";

const METADATA_PROPERTIES = new Set(["displayName", "description", "labels"]);

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function nodesOf(value: unknown): SyntaxNode[] {
  return Array.isArray(value) ? value.filter(syntaxNode) : [];
}

function unwrap(raw: unknown): SyntaxNode | undefined {
  let current = syntaxNode(raw) ? raw : undefined;
  while (current !== undefined) {
    if (
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression"
    ) {
      current = syntaxNode(current.expression) ? current.expression : undefined;
      continue;
    }
    return current;
  }
  return undefined;
}

function propertyKeyName(prop: SyntaxNode): string | undefined {
  if (prop.type !== "Property" || prop.computed === true) return undefined;
  const key = prop.key;
  if (!syntaxNode(key)) return undefined;
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "Literal" && typeof key.value === "string") return key.value;
  return undefined;
}

function defaultExportOffset(program: SyntaxNode): number {
  const decl = nodesOf(program.body).find((stmt) => stmt.type === "ExportDefaultDeclaration");
  return decl === undefined ? 0 : decl.start;
}

/**
 * Produces a path-independent normalized source representation of an Experiment
 * entry: resolves relative import specifiers to project-root POSIX paths and
 * strips pure metadata fields (displayName, description, labels, export const id).
 */
function pathIndependentExperimentSource(
  root: string,
  file: string,
  source: string,
): {
  readonly normalized: readonly (string | { readonly replacement: unknown })[];
  readonly exportLine: number;
  readonly exportColumn: number;
  readonly suppressed: boolean;
} {
  const parsed = parseSource(file, source);
  const suppressions = parseSuppressions(source, parsed.comments);
  const exportPos = sourcePosition(source, defaultExportOffset(parsed.program));
  const suppressed = isSuppressed(suppressions, exportPos.line, "experiment/duplicate-config");

  const replacements: SourceReplacement[] = [];
  const omitted: { readonly start: number; readonly end: number }[] = [];

  try {
    const declared = parseDeclaredId(parsed.program);
    if (declared !== undefined) {
      omitted.push({ start: declared.start, end: declared.end });
    }
  } catch {
    // Ignore malformed declared IDs here; discovery reports them independently.
  }

  for (const stmt of nodesOf(parsed.program.body)) {
    if (stmt.type === "ImportDeclaration" && syntaxNode(stmt.source) && typeof stmt.source.value === "string") {
      const specifier = stmt.source.value;
      if (specifier.startsWith(".")) {
        const resolved = toPosix(relative(root, resolve(dirname(file), specifier)));
        replacements.push({ start: stmt.source.start, end: stmt.source.end, value: `import:${resolved}` });
      }
      continue;
    }

    if (stmt.type !== "ExportDefaultDeclaration") continue;
    const call = unwrap(stmt.declaration);
    if (call?.type !== "CallExpression") continue;
    const arg0 = unwrap(nodesOf(call.arguments)[0]);
    if (arg0?.type !== "ObjectExpression") continue;
    for (const prop of nodesOf(arg0.properties)) {
      const key = propertyKeyName(prop);
      if (key === undefined || !METADATA_PROPERTIES.has(key)) continue;
      let end = prop.end;
      while (end < source.length && (source[end] === " " || source[end] === "\t")) end++;
      if (source[end] === ",") end++;
      omitted.push({ start: prop.start, end });
    }
  }

  const normalized = normalizedSourceParts(source, parsed.program, parsed.comments, replacements, omitted);
  return {
    normalized,
    exportLine: exportPos.line,
    exportColumn: exportPos.column,
    suppressed,
  };
}

/**
 * Discovers project Evals and Experiments without creating Sandboxes or network
 * connections and flags distinct Experiments whose execution config, selected
 * Evals, and attempt count are identical.
 */
export function detectDuplicateExperiments(input: {
  readonly cwd: string;
  readonly filterFiles: ReadonlySet<string> | undefined;
}): Effect.Effect<readonly LintDiagnostic[], DiscoveryError | Error> {
  return Effect.gen(function* () {
    const [evals, experiments] = yield* Effect.all([
      discoverEvals(input.cwd, { freshImport: true, generation: undefined }),
      discoverExperiments(input.cwd, { freshImport: true, generation: undefined }),
    ]);

    if (experiments.length < 2) return [];
    // Discovery reports real paths, so a project opened through a symbolic link needs its real root too.
    const root = yield* Effect.tryPromise({
      try: () => realpath(input.cwd),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    interface SignatureEntry {
      readonly id: string;
      readonly file: string;
      readonly line: number;
      readonly column: number;
      readonly suppressed: boolean;
      readonly digest: string;
    }

    const entries: SignatureEntry[] = [];
    for (const experiment of experiments) {
      const relFile = toPosix(relative(root, experiment.sourcePath));
      const source = yield* Effect.tryPromise({
        try: () => readFile(experiment.sourcePath, "utf8"),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const projection = pathIndependentExperimentSource(root, experiment.sourcePath, source);

      let selectedEvalIds: readonly string[];
      try {
        selectedEvalIds = resolveExperimentEvals({
          experimentId: experiment.id,
          models: experiment.models,
          tag: undefined,
          validateModelRequirements: false,
          selector: experiment.evals,
          cliPatterns: [],
          evals,
        }).selectedEvalIds.toSorted();
      } catch {
        selectedEvalIds = [];
      }

      const digest = hashIdentityPayload({
        adapter: adapterIdentity(experiment.adapter),
        models: experiment.models === undefined ? null : modelRolesToWire(experiment.models),
        model: experiment.model ?? null,
        reasoningEffort: experiment.reasoningEffort ?? null,
        flags: experiment.flags ?? {},
        attempts: experiment.attempts ?? 1,
        earlyExit: experiment.earlyExit ?? false,
        sandboxReuse: experiment.sandboxReuse ?? false,
        diff: experiment.diff ?? null,
        sharedState: experiment.sharedState?.key ?? null,
        sandboxLayer: sandboxLayerDefinitionIdentity(experiment.sandbox),
        selectedEvalIds,
        normalizedSource: projection.normalized,
      });

      entries.push({
        id: experiment.id,
        file: relFile,
        line: projection.exportLine,
        column: projection.exportColumn,
        suppressed: projection.suppressed,
        digest,
      });
    }

    const groups = new Map<string, SignatureEntry[]>();
    for (const entry of entries) {
      const list = groups.get(entry.digest) ?? [];
      list.push(entry);
      groups.set(entry.digest, list);
    }

    const meta = ruleMeta("experiment/duplicate-config");
    const diagnostics: LintDiagnostic[] = [];
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const ordered = group.toSorted((a, b) => a.file.localeCompare(b.file) || a.id.localeCompare(b.id));
      const canonical = ordered[0]!;
      for (const duplicate of ordered.slice(1)) {
        if (duplicate.suppressed) continue;
        if (
          input.filterFiles !== undefined &&
          !input.filterFiles.has(duplicate.file) &&
          !input.filterFiles.has(canonical.file)
        ) {
          continue;
        }
        diagnostics.push({
          ruleId: meta.id,
          severity: meta.defaultSeverity,
          file: duplicate.file,
          line: duplicate.line,
          column: duplicate.column,
          message: `Experiment "${duplicate.id}" duplicates "${canonical.id}" (${canonical.file}) with identical execution config, selected Evals, and attempts.`,
          suggestion: `Remove one duplicate Experiment or declare an explicit difference (model, flags, skills, sandbox, or selected Evals).`,
          tasteRef: meta.tasteRef,
        });
      }
    }

    return diagnostics.toSorted(compareDiagnostics);
  });
}
