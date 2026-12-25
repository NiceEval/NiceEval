// @concord-file
// @concord-implements docs/feature/lint/cli.md#内置规则
// @concord-implements docs/feature/lint/architecture.md

import { access, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { Effect } from "effect";
import { isMap, isPair, isScalar, isSeq, LineCounter, parseDocument } from "yaml";
import { sourcePosition, syntaxNode, walkSyntax, type SyntaxNode } from "../runner/source-normalization.ts";
import {
  callArguments,
  calleeName,
  collectTopLevelConsts,
  nodesOf,
  objectProperty,
  staticString,
  toPosix,
  unwrap,
} from "./ast-utils.ts";
import { compareDiagnostics, ruleMeta, type LintDiagnostic, type LintRuleId } from "./catalog.ts";
import { isSuppressed, type SuppressionIndex } from "./suppressions.ts";

export interface ComposeReferenceSource {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly source: string;
  readonly program: SyntaxNode;
  readonly suppressions: SuppressionIndex;
}

interface ComposeReference {
  readonly composeAbsPath: string;
  readonly tsCallLine: number;
  readonly tsSuppressions: SuppressionIndex;
}

const YAML_NEXT_LINE_DIRECTIVE = /^niceeval-lint-disable-next-line(?:\s+(.+))?$/u;
const YAML_FILE_DIRECTIVE = /^niceeval-lint-disable-file(?:\s+(.+))?$/u;
const FIXED_PORT_PATTERN = /^(?:[1-9]\d*)(?:-(?:[1-9]\d*))?$/u;

function parseRuleList(raw: string | undefined): readonly string[] | "all" {
  if (raw === undefined) return "all";
  const withoutReason = raw.split(/\s+--\s+/u)[0]?.trim() ?? "";
  if (withoutReason === "") return "all";
  const tokens = withoutReason
    .split(/[\s,]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return tokens.length === 0 ? "all" : tokens;
}

function parseYamlSuppressions(content: string): SuppressionIndex {
  let fileAll = false;
  const fileRules = new Set<string>();
  const lineAll = new Set<number>();
  const lineRules = new Map<number, Set<string>>();

  const lines = content.split(/\r\n|\n|\r/u);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const hash = line.indexOf("#");
    if (hash === -1) continue;
    const text = line.slice(hash + 1).trim();
    const nextMatch = YAML_NEXT_LINE_DIRECTIVE.exec(text);
    if (nextMatch !== null) {
      const targetLine = idx + 2;
      const rules = parseRuleList(nextMatch[1]);
      if (rules === "all") {
        lineAll.add(targetLine);
      } else {
        const set = lineRules.get(targetLine) ?? new Set<string>();
        for (const rule of rules) set.add(rule);
        lineRules.set(targetLine, set);
      }
      continue;
    }
    const fileMatch = YAML_FILE_DIRECTIVE.exec(text);
    if (fileMatch !== null) {
      const rules = parseRuleList(fileMatch[1]);
      if (rules === "all") {
        fileAll = true;
      } else {
        for (const rule of rules) fileRules.add(rule);
      }
    }
  }

  return { fileAll, fileRules, lineAll, lineRules };
}

function resolveComposeFileExpr(
  raw: unknown,
  fileDir: string,
  topLevelConsts: ReadonlyMap<string, SyntaxNode>,
): string | undefined {
  const node = unwrap(raw);
  if (node === undefined) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") {
    const init = topLevelConsts.get(node.name);
    return init === undefined ? undefined : resolveComposeFileExpr(init, fileDir, topLevelConsts);
  }
  const literal = staticString(node);
  if (literal !== undefined && literal.length > 0) {
    return resolve(fileDir, literal);
  }
  if (node.type === "NewExpression") {
    const callee = unwrap(node.callee);
    if (callee?.type === "Identifier" && callee.name === "URL") {
      const args = nodesOf(node.arguments);
      const spec = staticString(args[0]);
      if (spec !== undefined && spec.length > 0 && !spec.startsWith("http://") && !spec.startsWith("https://")) {
        return resolve(fileDir, spec);
      }
    }
  }
  return undefined;
}

function collectComposeReferences(entry: ComposeReferenceSource): readonly ComposeReference[] {
  const topLevelConsts = collectTopLevelConsts(entry.program);
  const fileDir = dirname(entry.absolutePath);
  const refs: ComposeReference[] = [];

  walkSyntax(entry.program, (node) => {
    if (node.type !== "CallExpression") return;
    if (calleeName(node) !== "dockerComposeSandbox") return;
    const args = callArguments(node);
    const configObj = unwrap(args[0]);
    if (configObj?.type !== "ObjectExpression") return;
    const fileProp = objectProperty(configObj, "file");
    if (fileProp === undefined || !syntaxNode(fileProp.value)) return;
    const composeAbsPath = resolveComposeFileExpr(fileProp.value, fileDir, topLevelConsts);
    if (composeAbsPath === undefined) return;
    refs.push({
      composeAbsPath,
      tsCallLine: sourcePosition(entry.source, node.start).line,
      tsSuppressions: entry.suppressions,
    });
  });

  return refs;
}

function isRootBindSource(source: string): boolean {
  const trimmed = source.trim();
  return trimmed === "." || trimmed === "./";
}

function hasFixedHostPort(spec: string): boolean {
  const withoutProto = spec.trim().replace(/\/(?:tcp|udp|sctp)$/iu, "");
  // Strip bracketed IPv6 host prefix before splitting on ':'.
  const sanitized = withoutProto.replace(/^\[[^\]]+\]:/u, "ipv6:");
  const parts = sanitized.split(":");
  if (parts.length === 2) {
    const hostPort = parts[0]!.trim();
    return FIXED_PORT_PATTERN.test(hostPort);
  }
  if (parts.length === 3) {
    const hostPort = parts[1]!.trim();
    return FIXED_PORT_PATTERN.test(hostPort);
  }
  return false;
}

function pathExists(filePath: string): Effect.Effect<boolean> {
  return Effect.tryPromise({
    try: () => access(filePath).then(() => true),
    catch: () => false,
  }).pipe(Effect.catch(() => Effect.succeed(false)));
}

function isMissingFile(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause.code === "ENOENT" || cause.code === "ENOTDIR")
  );
}

/**
 * Pure static YAML inspection for compose files referenced by
 * `dockerComposeSandbox({ file })` in selected TypeScript entries.
 */
export function lintReferencedComposeFiles(input: {
  readonly cwd: string;
  readonly entries: readonly ComposeReferenceSource[];
  readonly enabledRules: ReadonlySet<LintRuleId>;
}): Effect.Effect<readonly LintDiagnostic[], Error> {
  const checkUnsafe = input.enabledRules.has("sandbox/compose-unsafe-config");
  const checkFixedPort = input.enabledRules.has("sandbox/compose-fixed-host-port");
  if (!checkUnsafe && !checkFixedPort) return Effect.succeed([]);

  return Effect.gen(function* () {
    const refsByComposePath = new Map<string, ComposeReference[]>();
    for (const entry of input.entries) {
      for (const ref of collectComposeReferences(entry)) {
        const list = refsByComposePath.get(ref.composeAbsPath) ?? [];
        list.push(ref);
        refsByComposePath.set(ref.composeAbsPath, list);
      }
    }

    if (refsByComposePath.size === 0) return [];

    const diagnostics: LintDiagnostic[] = [];
    const unsafeMeta = ruleMeta("sandbox/compose-unsafe-config");
    const portMeta = ruleMeta("sandbox/compose-fixed-host-port");

    const sortedPaths = [...refsByComposePath.keys()].toSorted();
    for (const composeAbsPath of sortedPaths) {
      const refs = refsByComposePath.get(composeAbsPath)!;
      const content = yield* Effect.tryPromise({
        try: () => readFile(composeAbsPath, "utf8"),
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) =>
          isMissingFile(cause)
            ? Effect.succeed(undefined)
            : Effect.fail(cause instanceof Error ? cause : new Error(String(cause))),
        ),
      );
      if (content === undefined) continue;

      const relFile = toPosix(relative(input.cwd, composeAbsPath));
      const yamlSuppressions = parseYamlSuppressions(content);
      const lineCounter = new LineCounter();
      const doc = parseDocument(content, { lineCounter });

      if (doc.errors.length > 0 || !isMap(doc.contents)) continue;

      const composeDir = dirname(composeAbsPath);
      const [hasTestsDir, hasSolutionScript] = yield* Effect.all([
        pathExists(join(composeDir, "tests")),
        pathExists(join(composeDir, "solution.sh")),
      ]);
      const hasHiddenSibling = hasTestsDir || hasSolutionScript;

      const isSuppressedForRule = (yamlLine: number, ruleId: LintRuleId): boolean => {
        if (isSuppressed(yamlSuppressions, yamlLine, ruleId)) return true;
        return refs.every((ref) => isSuppressed(ref.tsSuppressions, ref.tsCallLine, ruleId));
      };

      const posOf = (range: readonly [number, number, number] | null | undefined): { line: number; col: number } => {
        if (range == null) return { line: 1, col: 1 };
        const pos = lineCounter.linePos(range[0]);
        return { line: pos.line, col: pos.col };
      };

      const servicesPair = doc.contents.items.find(
        (pair) => isPair(pair) && isScalar(pair.key) && pair.key.value === "services",
      );
      if (servicesPair === undefined || !isMap(servicesPair.value)) continue;

      for (const servicePair of servicesPair.value.items) {
        if (!isPair(servicePair) || !isMap(servicePair.value)) continue;
        const serviceName = isScalar(servicePair.key) ? String(servicePair.key.value) : "service";

        for (const propPair of servicePair.value.items) {
          if (!isPair(propPair) || !isScalar(propPair.key)) continue;
          const propKey = String(propPair.key.value);

          if (checkUnsafe && propKey === "container_name") {
            const val = isScalar(propPair.value) ? propPair.value.value : undefined;
            if (val !== null && val !== undefined && String(val).trim() !== "") {
              const { line, col } = posOf(propPair.key.range);
              if (!isSuppressedForRule(line, "sandbox/compose-unsafe-config")) {
                diagnostics.push({
                  ruleId: unsafeMeta.id,
                  severity: unsafeMeta.defaultSeverity,
                  file: relFile,
                  line,
                  column: col,
                  message: `Compose service "${serviceName}" sets fixed container_name "${String(val)}".`,
                  suggestion:
                    "Remove container_name so Docker Compose generates isolated container names per attempt and parallel runs do not collide.",
                  tasteRef: unsafeMeta.tasteRef,
                });
              }
            }
          }

          if (checkUnsafe && hasHiddenSibling && propKey === "volumes" && isSeq(propPair.value)) {
            for (const item of propPair.value.items) {
              let leaksRoot = false;
              let rawDesc = ".";
              if (isScalar(item) && typeof item.value === "string") {
                const colonIdx = item.value.indexOf(":");
                if (colonIdx !== -1 && isRootBindSource(item.value.slice(0, colonIdx))) {
                  leaksRoot = true;
                  rawDesc = item.value;
                }
              } else if (isMap(item)) {
                const srcPair = item.items.find((p) => isPair(p) && isScalar(p.key) && p.key.value === "source");
                if (
                  srcPair !== undefined &&
                  isScalar(srcPair.value) &&
                  typeof srcPair.value.value === "string" &&
                  isRootBindSource(srcPair.value.value)
                ) {
                  leaksRoot = true;
                  rawDesc = srcPair.value.value;
                }
              }
              if (leaksRoot) {
                const { line, col } = posOf(
                  item !== null && typeof item === "object" && "range" in item ? item.range : undefined,
                );
                if (!isSuppressedForRule(line, "sandbox/compose-unsafe-config")) {
                  const hiddenList = [hasTestsDir ? "tests/" : undefined, hasSolutionScript ? "solution.sh" : undefined]
                    .filter((item): item is string => item !== undefined)
                    .join(" and ");
                  diagnostics.push({
                    ruleId: unsafeMeta.id,
                    severity: unsafeMeta.defaultSeverity,
                    file: relFile,
                    line,
                    column: col,
                    message: `Compose service "${serviceName}" bind-mounts "${rawDesc}" while sibling ${hiddenList} exists in the task directory.`,
                    suggestion:
                      "Mount only explicit public subdirectories instead of '.' or './' so hidden verifier tests and solutions stay outside the agent sandbox.",
                    tasteRef: unsafeMeta.tasteRef,
                  });
                }
              }
            }
          }

          if (checkFixedPort && propKey === "ports" && isSeq(propPair.value)) {
            for (const item of propPair.value.items) {
              let fixedPort: string | undefined;
              if (isScalar(item) && typeof item.value === "string" && hasFixedHostPort(item.value)) {
                fixedPort = item.value;
              } else if (isMap(item)) {
                const publishedPair = item.items.find(
                  (p) => isPair(p) && isScalar(p.key) && p.key.value === "published",
                );
                if (publishedPair !== undefined && isScalar(publishedPair.value)) {
                  const pubVal = publishedPair.value.value;
                  if (
                    (typeof pubVal === "number" && Number.isFinite(pubVal) && pubVal > 0) ||
                    (typeof pubVal === "string" && FIXED_PORT_PATTERN.test(pubVal.trim()))
                  ) {
                    fixedPort = `published: ${String(pubVal)}`;
                  }
                }
              }
              if (fixedPort !== undefined) {
                const { line, col } = posOf(
                  item !== null && typeof item === "object" && "range" in item ? item.range : undefined,
                );
                if (!isSuppressedForRule(line, "sandbox/compose-fixed-host-port")) {
                  diagnostics.push({
                    ruleId: portMeta.id,
                    severity: portMeta.defaultSeverity,
                    file: relFile,
                    line,
                    column: col,
                    message: `Compose service "${serviceName}" binds fixed host port (${fixedPort}).`,
                    suggestion:
                      "Expose only the container port (for example '- 8080') or let Docker allocate an ephemeral host port so concurrent attempts do not clash.",
                    tasteRef: portMeta.tasteRef,
                  });
                }
              }
            }
          }
        }
      }
    }

    return diagnostics.toSorted(compareDiagnostics);
  });
}
