// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { dirname, relative, resolve } from "node:path";
import { parseDeclaredId } from "../runner/definition-id.ts";
import { hashIdentityPayload } from "../runner/execution-identity.ts";
import {
  normalizedSourceParts,
  sourcePosition,
  syntaxNode,
  walkSyntax,
  type SourceComment,
  type SourceReplacement,
  type SyntaxNode,
} from "../runner/source-normalization.ts";
import {
  collectTopLevelConsts,
  defaultExportNode,
  nodesOf,
  propertyKeyName,
  staticString,
  toPosix,
  unwrap,
} from "./ast-utils.ts";
import { compareDiagnostics, ruleMeta, type LintDiagnostic } from "./catalog.ts";
import { isSuppressed, type SuppressionIndex } from "./suppressions.ts";

const METADATA_PROPERTIES = new Set(["displayName", "description", "labels", "suite", "track"]);

export interface ParsedExperimentEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly experimentId: string;
  readonly source: string;
  readonly program: SyntaxNode;
  readonly comments: readonly SourceComment[];
  readonly suppressions: SuppressionIndex;
}

function isImportMetaUrl(raw: unknown): boolean {
  const node = unwrap(raw);
  if (node?.type !== "MemberExpression" || node.computed === true) return false;
  const prop = node.property;
  if (!syntaxNode(prop) || prop.type !== "Identifier" || prop.name !== "url") return false;
  const obj = unwrap(node.object);
  return obj?.type === "MetaProperty";
}

function trailingCommaRange(
  source: string,
  afterEnd: number,
  limit: number,
): { start: number; end: number } | undefined {
  let cursor = afterEnd;
  while (cursor < limit && (source[cursor] === " " || source[cursor] === "\t")) cursor++;
  if (cursor < limit && source[cursor] === ",") {
    return { start: cursor, end: cursor + 1 };
  }
  return undefined;
}

function collectMetadataOmissions(
  source: string,
  program: SyntaxNode,
  omitted: { readonly start: number; readonly end: number }[],
): void {
  const topLevelConsts = collectTopLevelConsts(program);
  const exportDecl = defaultExportNode(program);
  if (exportDecl === undefined) return;

  const rawDecl = unwrap(exportDecl.declaration);
  const resolvedDecl =
    rawDecl?.type === "Identifier" && typeof rawDecl.name === "string"
      ? (topLevelConsts.get(rawDecl.name) ?? rawDecl)
      : rawDecl;
  if (resolvedDecl?.type !== "CallExpression") return;

  const arg0 = unwrap(nodesOf(resolvedDecl.arguments)[0]);
  if (arg0?.type !== "ObjectExpression") return;

  const props = nodesOf(arg0.properties);
  const omittedIndexes = new Set<number>();

  for (let i = 0; i < props.length; i++) {
    const prop = props[i]!;
    const key = propertyKeyName(prop);
    if (key === undefined || !METADATA_PROPERTIES.has(key)) continue;
    omittedIndexes.add(i);
    let end = prop.end;
    const comma = trailingCommaRange(source, end, arg0.end);
    if (comma !== undefined) end = comma.end;
    omitted.push({ start: prop.start, end });
  }

  // Normalize trailing comma on the last retained property so two identical
  // configs do not differ solely because one had metadata after the last key.
  let lastKeptIndex = -1;
  for (let i = props.length - 1; i >= 0; i--) {
    if (!omittedIndexes.has(i)) {
      lastKeptIndex = i;
      break;
    }
  }
  if (lastKeptIndex !== -1) {
    const lastKept = props[lastKeptIndex]!;
    const limit = lastKeptIndex + 1 < props.length ? props[lastKeptIndex + 1]!.start : arg0.end;
    const comma = trailingCommaRange(source, lastKept.end, limit);
    if (comma !== undefined) omitted.push(comma);
  }
}

/**
 * Produces a path-independent normalized AST representation of an Experiment
 * entry without importing or executing user code: resolves relative import and
 * `new URL("./...", import.meta.url)` paths to project-root POSIX paths, strips
 * `displayName` / `description` / `labels` / `suite` / `track` / `export const id`, and strips
 * whitespace and comments.
 */
function pathIndependentExperimentSignature(
  projectRoot: string,
  entry: ParsedExperimentEntry,
): {
  readonly digest: string;
  readonly exportLine: number;
  readonly exportColumn: number;
  readonly suppressed: boolean;
} {
  const { source, program, comments, absolutePath, suppressions } = entry;
  const exportDecl = defaultExportNode(program);
  const exportOffset = exportDecl === undefined ? 0 : exportDecl.start;
  const exportPos = sourcePosition(source, exportOffset);
  const suppressed = isSuppressed(suppressions, exportPos.line, "experiment/duplicate-config");

  const replacements: SourceReplacement[] = [];
  const omitted: { readonly start: number; readonly end: number }[] = [];

  try {
    const declared = parseDeclaredId(program);
    if (declared !== undefined) {
      omitted.push({ start: declared.start, end: declared.end });
    }
  } catch {
    // Keep malformed declared IDs in the normalized source rather than dropping them.
  }

  collectMetadataOmissions(source, program, omitted);

  const fileDir = dirname(absolutePath);
  for (const stmt of nodesOf(program.body)) {
    if (
      (stmt.type === "ImportDeclaration" ||
        stmt.type === "ExportNamedDeclaration" ||
        stmt.type === "ExportAllDeclaration") &&
      syntaxNode(stmt.source) &&
      typeof stmt.source.value === "string"
    ) {
      const specifier = stmt.source.value;
      if (specifier.startsWith(".")) {
        const normalizedPath = toPosix(relative(projectRoot, resolve(fileDir, specifier)));
        replacements.push({ start: stmt.source.start, end: stmt.source.end, value: `import:${normalizedPath}` });
      }
    }
  }

  walkSyntax(program, (node) => {
    if (node.type !== "NewExpression") return;
    const callee = unwrap(node.callee);
    if (callee?.type !== "Identifier" || callee.name !== "URL") return;
    const args = nodesOf(node.arguments);
    if (args.length < 2 || !isImportMetaUrl(args[1])) return;
    const urlArg = args[0]!;
    const rawPath = staticString(urlArg);
    if (rawPath === undefined || !rawPath.startsWith(".")) return;
    const normalizedPath = toPosix(relative(projectRoot, resolve(fileDir, rawPath)));
    replacements.push({ start: urlArg.start, end: urlArg.end, value: `url:${normalizedPath}` });
  });

  const filteredReplacements = replacements.filter(
    (rep) => !omitted.some((drop) => drop.start < rep.end && rep.start < drop.end),
  );

  const normalized = normalizedSourceParts(source, program, comments, filteredReplacements, omitted);
  const digest = hashIdentityPayload({ normalized });

  return {
    digest,
    exportLine: exportPos.line,
    exportColumn: exportPos.column,
    suppressed,
  };
}

/**
 * Pure static AST duplicate detector for Experiments: zero dynamic imports,
 * zero network calls, and zero filesystem writes.
 */
export function detectDuplicateExperiments(input: {
  readonly projectRoot: string;
  readonly experiments: readonly ParsedExperimentEntry[];
  readonly filterFiles: ReadonlySet<string> | undefined;
}): readonly LintDiagnostic[] {
  if (input.experiments.length < 2) return [];

  interface SignatureEntry {
    readonly id: string;
    readonly file: string;
    readonly line: number;
    readonly column: number;
    readonly suppressed: boolean;
    readonly digest: string;
  }

  const groups = new Map<string, SignatureEntry[]>();
  for (const experiment of input.experiments) {
    const signature = pathIndependentExperimentSignature(input.projectRoot, experiment);
    const entry: SignatureEntry = {
      id: experiment.experimentId,
      file: experiment.relativePath,
      line: signature.exportLine,
      column: signature.exportColumn,
      suppressed: signature.suppressed,
      digest: signature.digest,
    };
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
        message: `Experiment "${duplicate.id}" duplicates "${canonical.id}" (${canonical.file}) with identical normalized execution configuration.`,
        suggestion:
          "Remove one duplicate Experiment or declare an explicit difference (model, flags, skills, sandbox, or selected Evals).",
        tasteRef: meta.tasteRef,
      });
    }
  }

  return diagnostics.toSorted(compareDiagnostics);
}
