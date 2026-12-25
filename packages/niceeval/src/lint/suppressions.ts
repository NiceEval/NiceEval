// @concord-file
// @concord-implements docs/feature/lint/cli.md#抑制注释
// @concord-implements docs/feature/lint/architecture.md

import { sourcePosition, type SourceComment } from "../runner/source-normalization.ts";

export interface SuppressionIndex {
  readonly fileAll: boolean;
  readonly fileRules: ReadonlySet<string>;
  readonly lineAll: ReadonlySet<number>;
  readonly lineRules: ReadonlyMap<number, ReadonlySet<string>>;
}

const NEXT_LINE_DIRECTIVE = /^niceeval-lint-disable-next-line(?:\s+(.+))?$/u;
const FILE_DIRECTIVE = /^niceeval-lint-disable-file(?:\s+(.+))?$/u;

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

/**
 * Extracts inline suppression directives strictly from syntax comments returned
 * by oxc-parser, so identical text inside string literals is never honored.
 */
export function parseSuppressions(source: string, comments: readonly SourceComment[]): SuppressionIndex {
  let fileAll = false;
  const fileRules = new Set<string>();
  const lineAll = new Set<number>();
  const lineRules = new Map<number, Set<string>>();

  for (const comment of comments) {
    const text = comment.value.trim();
    const nextLineMatch = NEXT_LINE_DIRECTIVE.exec(text);
    if (nextLineMatch !== null) {
      const targetLine = sourcePosition(source, comment.end).line + 1;
      const rules = parseRuleList(nextLineMatch[1]);
      if (rules === "all") {
        lineAll.add(targetLine);
      } else {
        const set = lineRules.get(targetLine) ?? new Set<string>();
        for (const rule of rules) set.add(rule);
        lineRules.set(targetLine, set);
      }
      continue;
    }

    const fileMatch = FILE_DIRECTIVE.exec(text);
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

export function isSuppressed(index: SuppressionIndex, line: number, ruleId: string): boolean {
  if (index.fileAll || index.fileRules.has(ruleId)) return true;
  if (index.lineAll.has(line)) return true;
  return index.lineRules.get(line)?.has(ruleId) === true;
}
