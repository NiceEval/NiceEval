import type { AssertionResult, AssertionRow, AssertionRows } from "./assertions.ts";
import type { Sources, Trace } from "./documents.ts";

export type LineTone = "send" | "passed" | "gate-fail" | "soft-fail" | "unavailable";

export interface SourceLine {
  readonly number: number;
  readonly text: string;
  readonly tone: LineTone | undefined;
  /** Assertions starting on this line. */
  readonly assertions: readonly AssertionRow[];
  /** Turns sent from this line. */
  readonly turnIds: readonly string[];
  readonly score: number | undefined;
}

export interface SourceFile {
  readonly sourceItemId: string;
  readonly path: string;
  /** Undefined when the file is too large to include. */
  readonly lines: readonly SourceLine[] | undefined;
}

export interface AttemptSources {
  /** The Eval's own file first, then other files its Assertions or Turns point to. */
  readonly used: readonly SourceFile[];
  /** Files recorded for the whole Run that this Attempt does not point to. */
  readonly otherPaths: readonly string[];
  readonly omitted: number;
  /** Turns a reader finds at the source line that sent them. */
  readonly shownTurnIds: ReadonlySet<string>;
  /** First recorded line of each Assertion. */
  readonly positions: ReadonlyMap<string, SourcePosition>;
}

export interface SourcePosition {
  readonly sourceItemId: string;
  readonly path: string;
  readonly line: number;
}

interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * Sources are recorded per Run, so the list also holds the files of every other Eval.
 * Only recorded Assertion and Turn positions, or the Eval's own path, tie a file to this Attempt.
 */
export function attemptSources(
  sources: Sources,
  turns: Trace["conversation"]["turns"],
  rows: AssertionRows,
  evalId: string,
): AttemptSources {
  const byEntry = new Map([...rows.attention, ...rows.settled].map((row) => [row.entryId, row]));
  const sites = sources.assertions.sourceSites.flatMap((site) =>
    site.source.state === "mapped" ? [{ ...site, sourceItemId: site.source.sourceItemId }] : [],
  );
  const sends = turns.flatMap(({ turnId, context }) =>
    context.state === "mapped"
      ? [{ turnId, sourceItemId: context.sourceItemId, start: context.start.line, end: context.end.line }]
      : [],
  );
  const paths = new Map<string, string>(sources.items.map((item) => [item.sourceItemId, item.path]));
  const pointed = new Set([...sites, ...sends].map((site) => site.sourceItemId));
  const own = ownSource(sources.items, pointed, evalId);
  const used = sources.items
    .filter((item) => item === own || pointed.has(item.sourceItemId))
    .sort((left, right) => Number(right === own) - Number(left === own));
  const positions = new Map<string, SourcePosition>();
  for (const site of [...sites].sort((left, right) => left.sourceOrder - right.sourceOrder)) {
    const path = paths.get(site.sourceItemId);
    if (path !== undefined && !positions.has(site.entryId))
      positions.set(site.entryId, { sourceItemId: site.sourceItemId, path, line: site.start.line });
  }
  return {
    used: used.map((item) => ({
      sourceItemId: item.sourceItemId,
      path: item.path,
      lines:
        item.content.state === "available"
          ? sourceLines(
              item.content.text,
              sites.flatMap((site) => {
                const row = byEntry.get(site.entryId);
                return site.sourceItemId !== item.sourceItemId || row === undefined
                  ? []
                  : [{ row, role: site.role, start: site.start.line, end: site.end.line }];
              }),
              sends.filter((send) => send.sourceItemId === item.sourceItemId),
            )
          : undefined,
    })),
    otherPaths: sources.items.filter((item) => !used.includes(item)).map((item) => item.path),
    omitted: sources.omittedItemCount,
    shownTurnIds: new Set(
      sends
        .filter((send) =>
          used.some((item) => item.sourceItemId === send.sourceItemId && item.content.state === "available"),
        )
        .map(({ turnId }) => turnId),
    ),
    positions,
  };
}

/** An Eval may declare any id, so a path match is preferred but a recorded position is enough. */
function ownSource(
  items: Sources["items"],
  pointed: ReadonlySet<string>,
  evalId: string,
): Sources["items"][number] | undefined {
  const pathId = (path: string) => path.replace(/^(?:.*\/)?evals\//u, "").replace(/(?:\.eval|\/eval)\.tsx?$/u, "");
  const matches = items
    .filter((item) => /(?:\.eval|\/eval)\.tsx?$/u.test(item.path))
    .filter((item) => evalId === pathId(item.path) || evalId.startsWith(`${pathId(item.path)}/`))
    .sort((left, right) => pathId(right.path).length - pathId(left.path).length);
  const candidates = items.filter((item) => pointed.has(item.sourceItemId));
  return matches[0] ?? candidates.find((item) => /(?:\.eval|\/eval)\.tsx?$/u.test(item.path)) ?? candidates[0];
}

function sourceLines(
  text: string,
  sites: readonly (Span & { readonly row: AssertionRow; readonly role: string })[],
  sends: readonly (Span & { readonly turnId: string })[],
): readonly SourceLine[] {
  const covers = (span: Span, line: number) => line >= span.start && line <= span.end;
  return text.split("\n").map((line, index) => {
    const number = index + 1;
    const here = sites.filter((site) => covers(site, number));
    const checks = here.filter((site) => site.role !== "score");
    const scores = here.filter((site) => site.role === "score" && site.row.score !== undefined);
    const lineSends = sends.filter((send) => covers(send, number));
    const starting = new Map(
      checks.filter((site) => site.start === number).map((site) => [site.row.entryId, site.row]),
    );
    return {
      number,
      text: line,
      tone: lineTone(checks.map((site) => site.row)) ?? (lineSends.length === 0 ? undefined : "send"),
      assertions: [...starting.values()],
      turnIds: lineSends.filter((send) => send.start === number).map(({ turnId }) => turnId),
      score: scores.length === 0 ? undefined : scores.reduce((sum, { row }) => sum + (row.score?.earned ?? 0), 0),
    };
  });
}

function lineTone(rows: readonly AssertionRow[]): LineTone | undefined {
  if (rows.length === 0) return undefined;
  const some = (...results: readonly AssertionResult[]) => rows.some((row) => results.includes(row.result));
  if (rows.some((row) => row.result === "mismatched" && row.gate === "failed")) return "gate-fail";
  if (some("mismatched")) return "soft-fail";
  if (some("unavailable", "errored", "not-applicable")) return "unavailable";
  return "passed";
}
