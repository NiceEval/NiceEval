// @concord-file
// @concord-implements docs/feature/inspection/cli.md
// @concord-implements docs/feature/inspection/architecture.md#run-inspection-insight
import { isDeepStrictEqual } from "node:util";
import { uncountedVerdicts } from "../inspection/uncounted-verdicts.ts";
import type { AgentJudgeTrace } from "../assertions/agent-judge-audit.ts";
import { assertionRoleLabel, assertionRoleCounts, assertionVerdictLine } from "../assertions/display.ts";
import type { InspectionSuccessDocumentFor } from "../inspection/protocol.ts";
import type { InspectionAttemptResult } from "../inspection/results.ts";
import type { AssertionDetailResult, PagedAssertionDetailSchema } from "../inspection/assertion-result.ts";
import type { AssertionFactValue } from "../assertions/record/model.ts";
import { formatNumericUnit } from "../assertions/quantity.ts";
import {
  experimentDisplayLabel,
  experimentOutputFields,
  sharedExperimentDisplayNames,
} from "../experiment/presentation.ts";
import {
  renderTerminal,
  type TerminalBlock,
  type TerminalPanelContentBlock,
  charDisplayWidth,
  stringWidth,
  padDisplay,
  wrapDisplay,
  panelContentWidth,
} from "../terminal/index.ts";
import type {
  Aggregate,
  AttemptView,
  DiffView,
  ExperimentView,
  ExecutionValue,
  ExecutionDisplayPreviewBlock,
  ExecutionDisplayDetailBlock,
  Metric,
  OverviewView,
  RunView,
  ScoredValue,
  SourcesView,
  TimingView,
  TraceDetailView,
  TraceItem,
  TraceView,
  UsageView,
} from "./model.ts";
import { projectMetric } from "./model.ts";
import { showCommand } from "../inspection/addressing.ts";
import { isTextMediaType } from "../inspection/artifacts.ts";
import { decodeBase64Bytes } from "../inspection/bytes.ts";
import { displayTextHasForbiddenCharacter } from "../record/family/execution-traces/schema.ts";
import type { InspectionProjectResult } from "../inspection/project-result.ts";
import type { IdentityExplanation } from "../runner/manifest.ts";
import { countedSummaries, factPhrase, recordedTextSummary, structuredSummary } from "./human-summary.ts";
import { isFileIdentityDelta, structuredIdentityPaths } from "../runner/identity-summary.ts";
import { normalizationSuffix, toolCommandText } from "../inspection/tool-command.ts";

const TERMINAL_OPTIONS = Object.freeze({ width: 80, mode: "plain" as const });

const terminal = (blocks: readonly TerminalBlock[]): string => renderTerminal(blocks, TERMINAL_OPTIONS);

const fmt = (value: number): string =>
  Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");

const metric = (value: Metric, formatValue: (value: number) => string = fmt): string => {
  if (value.value === undefined) return value.state;
  const rendered = formatValue(value.value);
  return value.state === "available" ? rendered : `${rendered} (${value.state})`;
};

/** Readers count Attempts from 1; the machine field `attemptOrdinal` starts at 0. */
const attemptNumber = ({ attemptOrdinal }: { readonly attemptOrdinal: number }): string => String(attemptOrdinal + 1);

const passRate = (value: Metric): string => metric(value, (rate) => `${fmt(rate * 100)}%`);

const duration = (value: Metric): string =>
  metric(value, (milliseconds) => {
    if (milliseconds < 1_000) return `${fmt(milliseconds)} ms`;
    if (milliseconds < 60_000) return `${fmt(milliseconds / 1_000)} s`;
    if (milliseconds < 3_600_000) return `${fmt(milliseconds / 60_000)} min`;
    return `${fmt(milliseconds / 3_600_000)} h`;
  });

const score = (value: ScoredValue, verdict: AttemptView["verdict"]): string =>
  value.state === "not-scored"
    ? value.state
    : `${fmt(value.earned)}/${fmt(value.possible)} (${value.state}${
        value.state === "unavailable" ? `; ${value.unavailable} unavailable` : ""
      }${
        value.state === "complete" && value.zeroedByGate === true
          ? `; zeroed by gate, raw ${fmt(value.rawEarned ?? value.earned)}`
          : value.state === "complete" && verdict === "scored"
            ? `; scored${value.earned < value.possible ? "; below max" : ""}`
            : ""
      })`;

function aggregateVerdictSummary(value: Aggregate): string {
  if (value.evaluationKind === "points") {
    return value.errored === 0 && value.skipped === 0
      ? `${value.scored} scored`
      : `${value.scored} scored; ${value.errored} errored; ${value.skipped} skipped`;
  }
  if (value.evaluationKind === "mixed") {
    return `${value.passed} passed; ${value.failed} failed; ${value.scored} scored; ${value.errored} errored; ${value.skipped} skipped`;
  }
  return value.failed === 0 && value.errored === 0 && value.skipped === 0
    ? `${value.passed} passed`
    : `${value.passed} passed; ${value.failed} failed; ${value.errored} errored; ${value.skipped} skipped`;
}

const aggregateEntries = (value: Aggregate): TerminalPanelContentBlock & { readonly kind: "keyValue" } => ({
  kind: "keyValue",
  entries: [
    { key: "Observed", value: `${value.observed}/${value.expected}` },
    {
      key: "Verdicts",
      value: aggregateVerdictSummary(value),
    },
    ...(value.evaluationKind === "points" ? [] : [{ key: "Pass rate", value: passRate(value.passRate) }]),
    ...(value.evaluationKind === "pass" ? [] : [{ key: "Score", value: metric(value.score) }]),
    { key: "Duration", value: duration(value.durationMs) },
    { key: "Tokens", value: metric(value.tokens) },
  ],
});

interface ExperimentGroup {
  readonly name: string | undefined;
  readonly experiments: OverviewView["experiments"];
}

function experimentGroup(experimentId: string): string | undefined {
  const separator = experimentId.indexOf("/");
  if (separator <= 0) return undefined;
  return experimentId.slice(0, separator);
}

function relativeToGroup(id: string, group: string | undefined): string {
  const prefix = group === undefined ? "" : `${group}/`;
  return prefix !== "" && id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function groupExperiments(value: OverviewView): readonly ExperimentGroup[] {
  const groups = new Map<string | undefined, OverviewView["experiments"][number][]>();
  for (const experiment of value.experiments) {
    const group = experimentGroup(experiment.experimentId);
    const members = groups.get(group) ?? [];
    members.push(experiment);
    groups.set(group, members);
  }
  return [...groups].map(([name, experiments]) => ({ name, experiments }));
}

const attemptBlocks = (
  cells: OverviewView["cells"],
  group: string | undefined,
  all: boolean,
  showFailed = false,
): readonly TerminalPanelContentBlock[] => {
  let shownErrors = 0;
  return cells.flatMap((cell) => {
    const showScore = cell.aggregate.evaluationKind !== "pass";
    const members = all
      ? cell.members
      : cell.members.filter((member) => {
          if (member.publication.state !== "published") return true;
          if (
            member.publication.verdict === "passed" ||
            member.publication.verdict === "scored" ||
            (member.publication.verdict === "failed" && !showFailed)
          )
            return false;
          if (member.publication.verdict !== "errored") return true;
          shownErrors += 1;
          return shownErrors <= 5;
        });
    if (cell.members.length > 0 && members.length === 0) return [];
    return [
      {
        meta: undefined,
        kind: "divider" as const,
        title: `Eval ${relativeToGroup(cell.evalId, group)}`,
        attachNext: true,
      },
      {
        kind: "table" as const,
        columns: [
          { header: "Attempt", maxWidth: 14 },
          { maxWidth: 40, header: "Verdict" },
          { maxWidth: 40, header: "Duration" },
          ...(showScore ? [{ maxWidth: 40, header: "Score" }] : []),
        ],
        overflow: "wrap" as const,
        rows:
          members.length === 0
            ? [
                [
                  "not-recorded",
                  "not-recorded",
                  duration(cell.aggregate.durationMs),
                  ...(showScore ? [metric(cell.aggregate.score)] : []),
                ],
              ]
            : members.map((member) => {
                function publicationLabel(): string {
                  if (member.publication.state === "published") return member.publication.attemptLocator;
                  if (member.publication.state === "absent") return `absent (${member.publication.reason})`;
                  return "pending";
                }
                return [
                  publicationLabel(),
                  member.publication.state === "published"
                    ? `${member.publication.verdict ?? "not-recorded"}${member.publication.stoppedAt?.state !== "available" || member.publication.stoppedAt.value === null ? "" : " stopped"}`
                    : member.publication.state,
                  member.publication.state === "published"
                    ? duration(member.publication.durationMs)
                    : member.publication.state,
                  ...(showScore
                    ? [
                        member.publication.state === "published"
                          ? `${metric(member.publication.score)}${member.publication.verdict === "scored" && member.publication.score.state === "available" && member.publication.score.value !== undefined ? " (scored)" : ""}`
                          : member.publication.state,
                      ]
                    : []),
                ];
              }),
      },
    ];
  });
};

const hiddenAttemptSummary = (cells: OverviewView["cells"], showFailed = false): string | undefined => {
  const counts = { passed: 0, scored: 0, failed: 0, errored: 0 };
  for (const cell of cells) {
    for (const member of cell.members) {
      if (member.publication.state !== "published") continue;
      const verdict = member.publication.verdict;
      if (verdict === "scored") {
        counts.scored += 1;
      } else if (verdict === "passed") {
        counts.passed += 1;
      } else if (verdict === "failed" || verdict === "errored") {
        counts[verdict] += 1;
      }
    }
  }
  const hidden = [
    ...(counts.passed > 0 ? [`${counts.passed} passed`] : []),
    ...(counts.scored > 0 ? [`${counts.scored} scored`] : []),
    ...(!showFailed && counts.failed > 0 ? [`${counts.failed} failed`] : []),
    ...(counts.errored > 5 ? [`${counts.errored - 5} errored`] : []),
  ];
  if (hidden.length === 0) return undefined;
  return `${hidden.join("; ")} Attempts hidden`;
};

const compactContinuation = (
  cells: OverviewView["cells"],
  experimentId: string,
  all: boolean,
  showFailed = false,
): readonly TerminalPanelContentBlock[] => {
  if (all) return [];
  const hidden = hiddenAttemptSummary(cells, showFailed);
  return hidden === undefined
    ? []
    : [
        {
          meta: undefined,
          kind: "divider",
          title: hidden,
          attachNext: true,
        },
        {
          kind: "keyValue",
          entries: [
            {
              key: "See more",
              value: showCommand({ experimentIds: [experimentId] }),
            },
          ],
        },
      ];
};

type ReferenceAttempts = ReadonlyMap<string, Pick<InspectionAttemptResult, "verdict" | "score">>;

function explanationKey(explanation: IdentityExplanation | undefined): string | undefined {
  if (explanation?.kind === "changed")
    return JSON.stringify(
      explanation.deltas.map((delta) => [
        delta.selector,
        delta.kind,
        isFileIdentityDelta(delta) ? null : (structuredIdentityPaths(delta) ?? [delta.from, delta.to]),
      ]),
    );
  if (explanation?.kind === "unexplained") return JSON.stringify(explanation.diagnostic);
  return undefined;
}

function gapExplanation(explanation: IdentityExplanation | undefined, count?: number): TerminalPanelContentBlock[] {
  if (explanation === undefined || explanation.kind === "match") return [];
  const suffix = count === undefined ? "" : ` · all ${count} attempts`;
  const lines =
    explanation.kind === "unexplained"
      ? [`Unexplained  ${explanation.diagnostic.summary}`]
      : [
          ...explanation.deltas.slice(0, 3).map((delta) => {
            if (isFileIdentityDelta(delta))
              return `Changed  ${delta.selector}${delta.kind === "changed" ? "" : ` (${delta.kind})`}`;
            const paths = structuredIdentityPaths(delta);
            if (paths !== undefined) return `Changed  ${delta.selector} (${paths})`;
            function deltaDetail(): string {
              if (delta.kind === "added") return `${delta.to ?? "?"}; added`;
              if (delta.kind === "removed") return `${delta.from ?? "?"}; removed`;
              return `${delta.from ?? "?"} → ${delta.to ?? "?"}`;
            }
            return `Changed  ${delta.selector} (${deltaDetail()})`;
          }),
          ...(explanation.deltas.length > 3 ? [`+${explanation.deltas.length - 3} more`] : []),
        ];
  return lines.map((line, index) => ({
    meta: undefined,
    kind: "divider",
    title: line + (index === 0 ? suffix : ""),
    attachNext: true,
  }));
}

function previousResultText(locator: string, attempts: ReferenceAttempts): string {
  const attempt = attempts.get(locator);
  const outcome =
    attempt === undefined
      ? "unavailable"
      : `${attempt.verdict ?? "unavailable"}${attempt.score.state === "not-scored" ? "" : `, ${attempt.score.state === "unavailable" ? "?" : fmt(attempt.score.earned)}/${fmt(attempt.score.possible)}`}`;
  return `Previous result ${locator} (${outcome})`;
}

function referenceSummary(project: InspectionProjectResult, attempts: ReferenceAttempts): TerminalPanelContentBlock[] {
  const previous = project.plannedAttempts.flatMap((slot) =>
    slot.state === "gap" && slot.previous !== null ? [slot.previous] : [],
  );
  if (previous.length === 0) return [];
  const results = previous.flatMap((slot) => {
    const attempt = attempts.get(slot.locator);
    return attempt === undefined ? [] : [attempt];
  });
  const pass = results.filter((attempt) => attempt.score.state === "not-scored");
  const scored = results.flatMap((attempt) => (attempt.score.state === "not-scored" ? [] : [attempt.score]));
  const passDenominator = pass.filter((attempt) => attempt.verdict !== undefined).length;
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: "Earlier results for these" },
    {
      kind: "keyValue",
      entries: [
        {
          key: "Previous attempts",
          value: `${previous.length} of ${project.coverage.gaps - undeterminedCount(project)} needing a run`,
        },
        {
          key: "Verdicts",
          value: (pass.length === 0
            ? ["scored", "errored", "skipped"]
            : scored.length === 0
              ? ["passed", "failed", "errored", "skipped"]
              : ["passed", "failed", "scored", "errored", "skipped"]
          )
            .map((verdict) => `${results.filter((attempt) => attempt.verdict === verdict).length} ${verdict}`)
            .join("; "),
        },
        ...(pass.length === 0
          ? []
          : [
              {
                key: "Pass rate",
                value:
                  passDenominator === 0
                    ? "unavailable"
                    : `${fmt((100 * pass.filter((attempt) => attempt.verdict === "passed").length) / passDenominator)}%`,
              },
            ]),
        ...(scored.length === 0
          ? []
          : [
              {
                key: "Score",
                value: `${scored.some((score) => score.state === "unavailable") ? "?" : fmt(scored.reduce((sum, score) => sum + score.earned, 0))}/${fmt(scored.reduce((sum, score) => sum + score.possible, 0))}`,
              },
            ]),
        { key: "Notice", value: "Prior configuration; rerun required to update target" },
      ],
    },
  ];
}

type ProjectGap = Extract<InspectionProjectResult["plannedAttempts"][number], { readonly state: "gap" }>;

function changedSelectorSummary(gaps: readonly ProjectGap[]): string {
  const counts = new Map<string, number>();
  for (const gap of gaps) {
    if (gap.explanation?.kind !== "changed") continue;
    for (const selector of new Set(gap.explanation.deltas.map((delta) => delta.selector)))
      counts.set(selector, (counts.get(selector) ?? 0) + 1);
  }
  const selectors = [...counts]
    .sort(([left, leftCount], [right, rightCount]) => rightCount - leftCount || left.localeCompare(right))
    .map(([selector]) => selector);
  const visible = selectors.slice(0, 3);
  if (selectors.length > 3) visible.push(`+${selectors.length - 3} more`);
  return visible.join(", ");
}

const CANNOT_TELL = "Cannot tell if it still applies";

function gapReasonSummary(gap: ProjectGap, changes: string): string {
  const reason: string = gap.reason;
  switch (reason) {
    case "no-result":
      return "Not run yet";
    case "pending":
      return "Running";
    case "not-published":
      return "Run did not finish";
    case "identity-mismatch":
      return `Needs rerun: ${changes || "inputs changed"}`;
    case "grading-identity-mismatch":
      return `Needs regrade: ${changes || "grading changed"}`;
    case "outcome-ineligible":
      return "Needs rerun: last attempt was ineligible";
    case "score-incomplete":
      return "Needs rerun: score incomplete";
    case "timeout-exceeded":
      return "Needs rerun: timed out";
    case "adoption-unproven":
      return "Needs review: earlier result not proven equivalent";
    case "dynamic-module-unresolved":
      return "Needs rerun: source could not be resolved";
    case "stateful-input":
      return "Reruns every time: uses state";
    case "applicability-unknown":
      return CANNOT_TELL;
    default:
      return "Needs rerun: evidence missing";
  }
}

function experimentGapSummary(gaps: readonly ProjectGap[]): string {
  const changes = changedSelectorSummary(gaps);
  const reasons = [...new Set(gaps.map((gap) => gapReasonSummary(gap, changes)))];
  return [...reasons.slice(0, 3), ...(reasons.length > 3 ? [`+${reasons.length - 3} more`] : [])].join("; ");
}

function projectGaps(project: InspectionProjectResult, experimentId: string): ProjectGap[] {
  return project.plannedAttempts.filter(
    (slot): slot is ProjectGap => slot.state === "gap" && slot.experimentId === experimentId,
  );
}

const isUndetermined = (gap: ProjectGap): boolean => gap.reason === "applicability-unknown";

/** Positions that a new Run would fill. Undetermined positions wait for their blocker, not for a rerun. */
function gapsToRun(project: InspectionProjectResult, experimentId: string): ProjectGap[] {
  return projectGaps(project, experimentId).filter((gap) => !isUndetermined(gap));
}

function undeterminedCount(project: InspectionProjectResult): number {
  return project.plannedAttempts.filter((slot) => slot.state === "gap" && isUndetermined(slot)).length;
}

/** Counts undetermined positions per Experiment, then states each distinct blocker once. */
function undeterminedPanel(project: InspectionProjectResult): TerminalBlock[] {
  const byExperiment = project.experiments.flatMap(({ experimentId }) => {
    const gaps = projectGaps(project, experimentId).filter(isUndetermined);
    return gaps.length === 0 ? [] : [{ experimentId, gaps }];
  });
  if (byExperiment.length === 0) return [];
  const blockers = new Map(
    byExperiment.flatMap(({ gaps }) =>
      gaps.flatMap(({ blocker }) => (blocker === undefined ? [] : [[JSON.stringify(blocker), blocker] as const])),
    ),
  );
  return [
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: CANNOT_TELL,
      blocks: [
        ...byExperiment.flatMap(({ experimentId, gaps }): TerminalPanelContentBlock[] => {
          const latest = gaps.flatMap(({ evalId, latestAttempt }) =>
            latestAttempt === null
              ? []
              : [[evalId, latestAttempt.locator, latestAttempt.verdict ?? "unavailable"] as const],
          );
          return [
            {
              meta: undefined,
              attachNext: false,
              kind: "divider",
              title: `${experimentId}  ${gaps.length} cannot tell`,
            },
            ...(latest.length === 0
              ? []
              : [
                  {
                    kind: "table" as const,
                    columns: ["Eval", "Latest Attempt", "Verdict"].map((header) => ({ maxWidth: 40, header })),
                    rows: latest.slice(0, EXAMPLE_LIMIT),
                    overflow: "wrap" as const,
                  },
                ]),
            ...(latest.length > EXAMPLE_LIMIT
              ? [
                  {
                    kind: "keyValue" as const,
                    entries: [
                      {
                        key: "More",
                        value: `${latest.length - EXAMPLE_LIMIT}; ${showCommand({ experimentIds: [experimentId] })}`,
                      },
                    ],
                  },
                ]
              : []),
          ];
        }),
        ...[...blockers.values()].map(({ summary, actions }) => ({
          kind: "keyValue" as const,
          entries: [
            { key: "Cause", value: summary },
            ...actions.map((action, index) => ({ key: index === 0 ? "Fix" : "", value: action })),
          ],
        })),
      ],
    },
  ];
}

function isSourceReviewedSlot(slot: InspectionProjectResult["plannedAttempts"][number]): boolean {
  return (
    slot.state === "reuse" && slot.explanation?.kind === "match" && slot.explanation.via.includes("source-review/v1")
  );
}

function projectSourceReviewedCount(project: InspectionProjectResult, experimentId?: string): number {
  return project.plannedAttempts.filter(
    (slot) => isSourceReviewedSlot(slot) && (experimentId === undefined || slot.experimentId === experimentId),
  ).length;
}

export function currentProjectNextCommands(project: InspectionProjectResult): readonly string[] {
  const experiments = project.experiments
    .map(({ experimentId }) => ({ experimentId, count: gapsToRun(project, experimentId).length }))
    .filter(({ count }) => count > 0)
    .sort((left, right) => right.count - left.count || left.experimentId.localeCompare(right.experimentId));
  const count = experiments.length > 3 ? 2 : 3;
  const commands = experiments.slice(0, count).map((experiment) => `niceeval exp ${experiment.experimentId} --dry`);
  if (experiments.length > 3)
    commands.push(
      `+${experiments.length - count} more: ${showCommand({ experimentIds: [experiments[count]!.experimentId] })}`,
    );
  return commands;
}

/** Current availability supplements the exact Experiment's recorded cost and result view. */
export function renderCurrentExperimentNeedsRun(project: InspectionProjectResult): string {
  const blocks: TerminalBlock[] = [];
  if (project.coverage.gaps === 0) return "";
  for (const experiment of project.experiments) {
    const gaps = gapsToRun(project, experiment.experimentId);
    if (gaps.length === 0) continue;
    const first = gaps[0]!;
    const key = explanationKey(first.explanation);
    const shared = key !== undefined && gaps.every((gap) => explanationKey(gap.explanation) === key);
    blocks.push({
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Need a run · ${experiment.experimentId}`,
      blocks: [
        ...(shared
          ? [
              {
                meta: undefined,
                kind: "divider" as const,
                title: experimentGapSummary(gaps),
                attachNext: true,
              },
              ...gapExplanation(first.explanation, gaps.length),
            ]
          : []),
        ...gaps.flatMap((gap): TerminalPanelContentBlock[] => [
          { meta: undefined, kind: "divider", title: `Eval ${gap.evalId}`, attachNext: true },
          ...(shared
            ? []
            : [
                {
                  meta: undefined,
                  kind: "divider" as const,
                  title: gapReasonSummary(gap, changedSelectorSummary([gap])),
                  attachNext: true,
                },
                ...gapExplanation(gap.explanation),
              ]),
        ]),
      ],
    });
  }
  return terminal([...blocks, ...undeterminedPanel(project)]);
}

export function renderOverview(
  value: OverviewView,
  options: {
    readonly all: boolean;
    readonly source:
      | { readonly kind: "current"; readonly project: InspectionProjectResult }
      | { readonly kind: "recorded" | "default" };
  } = { all: false, source: { kind: "default" } },
): string {
  const selectedRuns = value.selectedRuns ?? [];
  const displayNames = sharedExperimentDisplayNames(selectedRuns);
  const all = options.all;
  const current = options.source.kind === "current" ? options.source.project : undefined;
  const cannotTell = current === undefined ? 0 : undeterminedCount(current);
  const needRun = current === undefined ? 0 : current.coverage.gaps - cannotTell;
  // A zero is only worth stating when nothing else explains the missing results.
  const showNeedRun = needRun > 0 || cannotTell === 0;
  const sourceReviewedTotal = current === undefined ? 0 : projectSourceReviewedCount(current);
  const uncounted = current === undefined ? [] : uncountedVerdicts(current);
  function resultsTitle(): string {
    if (current !== undefined) return "Current results";
    return options.source.kind === "recorded" ? "Recorded results" : "NiceEval results";
  }
  const blocks: TerminalBlock[] = [
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: resultsTitle(),
      blocks: [
        { meta: undefined, attachNext: false, kind: "divider", title: "Totals" },
        current === undefined
          ? aggregateEntries(value.totals)
          : {
              kind: "keyValue",
              entries: [
                { key: "Up to date", value: `${current.coverage.covered}/${current.coverage.expected}` },
                ...(sourceReviewedTotal > 0
                  ? [
                      {
                        key: "Source-reviewed",
                        value: `${sourceReviewedTotal} (human-confirmed source refactor)`,
                      },
                    ]
                  : []),
                ...(showNeedRun ? [{ key: "Need a run", value: String(needRun) }] : []),
                ...(cannotTell > 0 ? [{ key: "Cannot tell", value: String(cannotTell) }] : []),
                {
                  key: "Verdicts",
                  value: aggregateVerdictSummary(value.totals),
                },
                ...(uncounted.length === 0
                  ? []
                  : [
                      {
                        key: "Not counted",
                        value: uncounted.map(({ verdict, count }) => `${count} ${verdict}`).join("; "),
                      },
                    ]),
                ...(value.totals.evaluationKind === "points"
                  ? []
                  : [{ key: "Pass rate", value: passRate(value.totals.passRate) }]),
                ...(value.totals.evaluationKind === "pass"
                  ? []
                  : [{ key: "Score", value: metric(value.totals.score) }]),
              ],
            },
      ],
    },
  ];
  if (selectedRuns.length > 0) {
    blocks.push({
      kind: "panel",
      title: "Runs",
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      blocks: [runPresentationRows(selectedRuns)],
    });
  }
  if (value.experiments.length > 0) {
    const groups = groupExperiments(value);
    blocks.push({
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: "Experiments",
      blocks: groups.flatMap((group) => {
        const showPassRate = group.experiments.some(({ aggregate }) => aggregate.evaluationKind !== "points");
        const showScore = group.experiments.some(({ aggregate }) => aggregate.evaluationKind !== "pass");
        return [
          ...(group.name === undefined
            ? []
            : [{ meta: undefined, attachNext: false, kind: "divider" as const, title: group.name }]),
          {
            overflow: "truncate",
            kind: "table" as const,
            columns: [
              { maxWidth: 40, header: "Experiment" },
              { maxWidth: 40, header: current === undefined ? "Observed" : "Up to date" },
              ...(current === undefined
                ? [
                    { maxWidth: 40, header: "Adapter" },
                    { maxWidth: 40, header: "Model" },
                  ]
                : [
                    ...(showNeedRun ? [{ maxWidth: 40, header: "Need a run" }] : []),
                    ...(cannotTell > 0 ? [{ maxWidth: 40, header: "Cannot tell" }] : []),
                  ]),
              ...(showPassRate ? [{ maxWidth: 40, header: "Pass rate" }] : []),
              ...(showScore ? [{ maxWidth: 40, header: "Score" }] : []),
            ],
            rows: group.experiments.map((experiment) => {
              const reviewed = current === undefined ? 0 : projectSourceReviewedCount(current, experiment.experimentId);
              return [
                experimentDisplayLabel(experimentOutputFields(experiment.experimentId, displayNames)),
                `${experiment.aggregate.observed}/${experiment.aggregate.expected}${
                  reviewed > 0 ? ` (${reviewed} source-reviewed)` : ""
                }`,
                ...(current === undefined
                  ? [adapterValue(experiment.adapter), executionValue(experiment.model)]
                  : [
                      ...(showNeedRun ? [String(gapsToRun(current, experiment.experimentId).length)] : []),
                      ...(cannotTell > 0
                        ? [
                            String(
                              projectGaps(current, experiment.experimentId).length -
                                gapsToRun(current, experiment.experimentId).length,
                            ),
                          ]
                        : []),
                    ]),
                ...(showPassRate ? [passRate(experiment.aggregate.passRate)] : []),
                ...(showScore ? [metric(experiment.aggregate.score)] : []),
              ];
            }),
          },
        ];
      }),
    });
  }
  if (current !== undefined) {
    if (needRun > 0)
      blocks.push({
        meta: undefined,
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: "Need a run",
        blocks: current.experiments.flatMap((experiment): TerminalPanelContentBlock[] => {
          const gaps = gapsToRun(current, experiment.experimentId);
          if (gaps.length === 0) return [];
          return [
            {
              meta: undefined,
              attachNext: false,
              kind: "divider",
              title: `${experiment.experimentId}  ${gaps.length} need a run · ${experimentGapSummary(gaps)}`,
            },
          ];
        }),
      });
    blocks.push(...undeterminedPanel(current));
    if (all)
      for (const experiment of value.experiments)
        blocks.push({
          meta: undefined,
          footerCommand: undefined,
          capWidth: true,
          kind: "panel",
          title: `Attempts · ${experiment.experimentId}`,
          blocks: attemptBlocks(
            value.cells.filter((cell) => cell.experimentId === experiment.experimentId),
            undefined,
            true,
            true,
          ),
        });
    return terminal(blocks);
  }
  if (value.cells.length > 0) {
    for (const group of groupExperiments(value)) {
      const experimentIds = new Set(group.experiments.map(({ experimentId }) => experimentId));
      const cells = value.cells.filter(({ experimentId }) => experimentIds.has(experimentId));
      blocks.push({
        meta: undefined,
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: group.name === undefined ? "Attempts" : `Attempts · ${group.name}`,
        blocks: group.experiments.flatMap((experiment) => {
          const experimentCells = cells.filter(({ experimentId }) => experimentId === experiment.experimentId);
          return [
            {
              meta: undefined,
              kind: "divider" as const,
              title: `Experiment ${experimentDisplayLabel(experimentOutputFields(experiment.experimentId, displayNames))}`,
              attachNext: true,
            },
            ...attemptBlocks(experimentCells, group.name, all),
            ...compactContinuation(experimentCells, experiment.experimentId, all),
          ];
        }),
      });
    }
  }
  return terminal(blocks);
}

function adapterValue(value: import("./model.ts").AdapterValue): string {
  if (value.state === "mixed") return "mixed";
  if (value.state === "none") return "—";
  const identity = value.value;
  return identity.behaviorRevision === undefined
    ? `${identity.name} (${identity.contract}; revision not declared)`
    : `${identity.name} (${identity.contract}; revision ${identity.behaviorRevision})`;
}

export function renderExperiment(value: ExperimentView): string {
  const { totalCosts, coverage } = value.costSummary;
  const selectedRuns = value.selectedRuns ?? [];
  const display = experimentOutputFields(value.experimentId, sharedExperimentDisplayNames(selectedRuns));
  return terminal([
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Experiment ${experimentDisplayLabel(display)}`,
      blocks: [
        ...(selectedRuns.length === 0 ? [] : [runPresentationRows(selectedRuns)]),
        {
          kind: "keyValue",
          entries: [
            {
              key: "labels",
              value:
                Object.entries(value.labels)
                  .map(([key, label]) => `${key}=${label.state === "available" ? label.value : label.state}`)
                  .join(", ") || "—",
            },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Plugins" },
        {
          overflow: "truncate",
          kind: "table",
          columns: ["Name", "Key", "Identity"].map((header) => ({ maxWidth: 40, header })),
          rows: value.plugins.map((plugin) => [plugin.name, plugin.key, structuredSummary(plugin.identity)]),
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Notes" },
        {
          overflow: "truncate",
          kind: "table",
          columns: ["Label", "Count", "Min", "Median", "P90", "Max"].map((header) => ({ maxWidth: 40, header })),
          rows: value.notes.map((note) => [
            note.label,
            String(note.count),
            ...[note.min, note.median, note.p90, note.max].map((n) => formatNumericUnit(n, note.unit)),
          ]),
        },
        {
          meta: undefined,
          attachNext: false,
          kind: "divider",
          title: totalCosts.state === "complete" ? "Experiment total costs" : "Experiment known subtotal",
        },
        ...totalCostBlocks(totalCosts).slice(1),
        {
          kind: "keyValue",
          entries: [
            { key: "Scope", value: "Latest recorded attempts; replaced executions excluded" },
            { key: "Planned attempts", value: String(coverage.plannedAttemptCount) },
            { key: "Recorded attempts", value: String(coverage.recordedAttemptCount) },
            { key: "Unique origin Attempts", value: String(coverage.originAttemptCount) },
            { key: "Attempts with complete costs", value: String(coverage.completeAttemptCount) },
            { key: "Attempts with partial costs", value: String(coverage.partialAttemptCount) },
            { key: "Attempts with unavailable costs", value: String(coverage.unavailableAttemptCount) },
            { key: "Missing attempts", value: String(coverage.missingAttemptCount) },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Summary" },
        aggregateEntries(value.aggregate),
        { meta: undefined, attachNext: false, kind: "divider", title: "Attempts" },
        ...attemptBlocks(value.cells, undefined, true),
        { meta: undefined, attachNext: false, kind: "divider", title: "Models and usage" },
        {
          kind: "keyValue",
          entries: [
            {
              key: "Origin Attempts",
              value: `${value.modelUsage.attempts.length} shown; ${value.modelUsage.totalAttemptCount} selected; ${value.modelUsage.omittedAttemptCount} omitted; ${value.modelUsage.unresolvedAttemptCount} unresolved`,
            },
            { key: "Scope", value: "Per origin Attempt; recorded calls only" },
          ],
        },
        ...value.modelUsage.attempts.flatMap<TerminalPanelContentBlock>((attempt) => [
          { meta: undefined, attachNext: false, kind: "divider", title: `Attempt ${attempt.locator}` },
          {
            kind: "keyValue",
            entries: [{ key: "Origin Run", value: attempt.originRunId }],
          },
          ...totalCostBlocks(attempt.usage.totalCosts),
          ...modelUsageBlocks(attempt.usage),
          ...(attempt.otherGradings ?? []).flatMap(({ locator, judgeUsage }) =>
            judgeUsageBlocks(`Judge usage of ${locator}`, judgeUsage),
          ),
          { meta: undefined, attachNext: false, kind: "divider", title: "Application totals" },
          { kind: "keyValue", entries: usageTotalEntries(attempt.usage.totals, attempt.usage.state) },
        ]),
      ],
    },
  ]);
}

function runPresentationRows(runs: NonNullable<OverviewView["selectedRuns"]>): TerminalPanelContentBlock {
  return { kind: "keyValue", entries: runs.map((run) => ({ key: run.runId, value: experimentDisplayLabel(run) })) };
}

function executionValue(value: ExecutionValue): string {
  return value.state === "available" ? value.value : value.state;
}

// @concord-code
// @concord-implements docs/feature/inspection/use-case/inspection-check-completeness.md
export function renderRun(value: RunView, options: { readonly compact?: boolean } = {}): string {
  const blocks: TerminalBlock[] = [
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Run ${value.runId}`,
      blocks: [
        {
          kind: "keyValue",
          entries: [
            {
              key: "Experiment",
              value: experimentDisplayLabel({
                experimentId: value.experimentId,
                displayName: value.displayName ?? value.experimentId,
              }),
            },
            {
              key: "Adapter",
              value:
                value.adapter === undefined
                  ? "not recorded"
                  : adapterValue({ state: "available", value: value.adapter }),
            },
            { key: "State", value: factPhrase(value.state) },
            ...sourceEntries(value.source),
            { key: "Started", value: new Date(value.startedAt).toISOString() },
            ...(value.completedAt === undefined
              ? []
              : [
                  {
                    key: "Completed",
                    value: new Date(value.completedAt).toISOString(),
                  },
                ]),
            {
              key: "Summary",
              value: `${value.observed}/${value.expected} attempts observed`,
            },
            {
              key: "Verdicts",
              value: (() => {
                let passed = 0;
                let failed = 0;
                let scored = 0;
                let errored = 0;
                let skipped = 0;
                let pending = 0;
                for (const member of value.members) {
                  if (member.verdict === "passed") passed += 1;
                  else if (member.verdict === "failed") failed += 1;
                  else if (member.verdict === "scored") scored += 1;
                  else if (member.verdict === "errored") errored += 1;
                  else if (member.verdict === "skipped") skipped += 1;
                  else pending += 1;
                }
                const parts = [
                  ...(scored > 0 && passed === 0 && failed === 0
                    ? [`${scored} scored`]
                    : [
                        `${passed} passed`,
                        `${failed} failed (assertion)`,
                        ...(scored > 0 ? [`${scored} scored`] : []),
                      ]),
                  `${errored} errored (execution/env)`,
                  ...(skipped > 0 ? [`${skipped} skipped`] : []),
                  ...(pending > 0 ? [`${pending} pending`] : []),
                ];
                return parts.join("; ");
              })(),
            },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Coverage" },
        {
          kind: "keyValue",
          entries: [
            { key: "State", value: factPhrase(value.coverage.state) },
            {
              key: "Members",
              value: `${value.coverage.observedMemberCount}/${value.coverage.expectedMemberCount} observed; ${value.coverage.completeMemberCount} complete`,
            },
            { key: "Facts", value: String(value.coverage.factCount) },
            {
              key: "Limitations",
              value: String(value.coverage.limitations.length),
            },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Usage" },
        runUsageBlocks(value.usage),
        { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
        runLocatedLimitationTable(value.limitations),
      ],
    },
  ];
  for (const diagnostic of value.diagnostics) {
    const affected = value.members.filter((member) =>
      diagnostic.affectedPlannedAttemptIds.includes(member.plannedAttemptId),
    );
    const stage = {
      "run.before": "Experiment before",
      "run.discovery": "Discovery",
      "run.plan": "Planning",
      "run.dispatch": "Before dispatch",
      "run.after": "Experiment after",
    }[diagnostic.phase];
    blocks.push({
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: "Run error",
      blocks: [
        {
          kind: "keyValue",
          entries: [
            { key: "Stage", value: stage },
            { key: "Error", value: diagnostic.summary },
            { key: "Affected attempt count", value: String(affected.length) },
          ],
        },
        {
          overflow: "truncate",
          kind: "table",
          columns: [
            { maxWidth: 40, header: "Eval" },
            { maxWidth: 40, header: "Attempt number" },
          ],
          rows: affected.map((member) => [member.evalId, attemptNumber(member)]),
        },
      ],
    });
  }
  if (options.compact === true) {
    blocks.push({
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Planned attempts (${value.members.length})`,
      blocks: [
        {
          overflow: "wrap",
          kind: "table",
          columns: [
            { maxWidth: 44, header: "Eval" },
            { maxWidth: 6, header: "No." },
            { maxWidth: 12, header: "Verdict" },
            { maxWidth: 16, header: "Score" },
            { maxWidth: 14, header: "State" },
            { maxWidth: 24, header: "Attempt" },
          ],
          rows: value.members.map((member) => [
            member.evalId,
            attemptNumber(member),
            member.verdict ?? "not recorded",
            metric(member.score),
            factPhrase(member.state),
            member.locator ?? "not recorded",
          ]),
        },
      ],
    });
    return terminal(blocks);
  }
  for (const member of value.members) {
    function executionRelation(): string {
      if (member.execution.state === "not-recorded") return "not recorded";
      switch (member.execution.relation) {
        case "origin":
          return "Recorded in this Run";
        case "reference":
          return "Recorded in an earlier Run";
        default:
          return "not recorded";
      }
    }
    blocks.push({
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Planned attempt ${member.plannedAttemptId}`,
      meta: factPhrase(member.state),
      blocks: [
        {
          kind: "keyValue",
          entries: [
            { key: "Eval", value: member.evalId },
            { key: "Attempt number", value: attemptNumber(member) },
            { key: "Attempt", value: member.locator ?? "not recorded" },
            {
              key: "Execution",
              value: executionRelation(),
            },
            {
              key: "Outcome",
              value: member.execution.state === "recorded" ? member.execution.outcome : "not recorded",
            },
            {
              key: "Verdict",
              value: `${member.verdict ?? "not recorded"}${member.replacedVerdict === undefined || member.replacedVerdict === (member.verdict ?? null) ? "" : ` (was ${member.replacedVerdict ?? "not recorded"})`}`,
            },
            {
              key: "Score",
              value: `${metric(member.score)}${member.verdict === "scored" && member.score.state === "available" && member.score.value !== undefined ? " (scored)" : ""}`,
            },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Coverage" },
        {
          kind: "keyValue",
          entries: [
            { key: "State", value: factPhrase(member.coverage.state) },
            { key: "Facts", value: String(member.coverage.facts.length) },
            {
              key: "Limitations",
              value: String(member.coverage.limitations.length),
            },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Usage" },
        memberUsageBlocks(member.usage),
        { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
        runMemberLimitationTable(member.limitations),
      ],
    });
  }
  return terminal(blocks);
}

const sourceEntries = (source: "archive" | undefined) =>
  source === undefined ? [] : [{ key: "Source", value: source }];

function runUsageBlocks(value: RunView["usage"]): TerminalPanelContentBlock & { readonly kind: "keyValue" } {
  return {
    kind: "keyValue",
    entries: [
      { key: "State", value: factPhrase(value.state) },
      {
        key: "Members",
        value: `${value.observedMemberCount}/${value.expectedMemberCount} observed; ${value.recordedAttemptCount} recorded attempts`,
      },
      ...usageTotalEntries(value.totals, value.state),
      { key: "Limitations", value: String(value.limitations.length) },
    ],
  };
}

function memberUsageBlocks(
  value: RunView["members"][number]["usage"],
): TerminalPanelContentBlock & { readonly kind: "keyValue" } {
  return {
    kind: "keyValue",
    entries: [
      { key: "State", value: factPhrase(value.state) },
      {
        key: "Summary",
        value:
          value.summary === null
            ? missingUsage(value.state)
            : `${value.summary.turnCount} turns; ${value.summary.observationCount} observations`,
      },
      ...usageTotalEntries(value.totals, value.state),
      {
        key: "Limitations",
        value: boundedPreview(value.limitations.length, value.limitationsTruncated, value.omittedLimitationCount),
      },
    ],
  };
}

type RunMemberLimitation = RunView["members"][number]["limitations"][number];

function runMemberLimitationTable(
  values: readonly RunMemberLimitation[],
): TerminalPanelContentBlock & { readonly kind: "table" } {
  return {
    kind: "table",
    columns: [{ maxWidth: 40, header: "Limitation" }],
    rows: countedSummaries(values.map(formatRunMemberLimitation)).map((value) => [value]),
    overflow: "wrap",
  };
}

function runLocatedLimitationTable(
  values: RunView["limitations"],
): TerminalPanelContentBlock & { readonly kind: "table" } {
  const groups = new Map<string, { plannedAttemptId: string; locator: string; summary: string; count: number }>();
  for (const value of values) {
    const summary = formatRunMemberLimitation(value.limitation);
    const key = `${value.plannedAttemptId}\0${summary}`;
    const previous = groups.get(key);
    if (previous === undefined)
      groups.set(key, {
        plannedAttemptId: value.plannedAttemptId,
        locator: value.locator ?? "not recorded",
        summary,
        count: 1,
      });
    else previous.count++;
  }
  return {
    kind: "table",
    columns: [
      { maxWidth: 40, header: "Planned attempt" },
      { maxWidth: 40, header: "Attempt" },
      { maxWidth: 40, header: "Limitation" },
    ],
    rows: [...groups.values()].map((value) => [
      value.plannedAttemptId,
      value.locator,
      value.count === 1 ? value.summary : `${value.summary} ×${value.count}`,
    ]),
    overflow: "wrap",
  };
}

function formatRunMemberLimitation(value: RunMemberLimitation): string {
  switch (value.kind) {
    case "member-not-observed":
      return `Attempt not observed; ${factPhrase(value.state)}`;
    case "attempt-unresolved":
      return `Attempt could not be read; run ${value.originRunId}; attempt ${value.attemptId}`;
    case "coverage":
      return formatAttemptLimitation(value.detail);
    case "usage":
      return `Usage; ${formatUsageLimitation(value.detail)}`;
  }
}

type AttemptLimitation = RunView["members"][number]["coverage"]["limitations"][number];

function formatAttemptLimitation(value: AttemptLimitation): string {
  if ("channel" in value) {
    return `${factPhrase(value.channel)} ${factPhrase(value.status)}${value.reason === undefined ? "" : ` (${factPhrase(value.reason)})`}`;
  }
  return `Assertion material ${factPhrase(value.state)} (${factPhrase(value.reason)}; ${value.limitations.length} material limitations)`;
}

// @concord-code
// @concord-implements docs/feature/inspection/cli.md
// @concord-implements docs/feature/error-classification/use-case/reading-errored.md
export function renderAttempt(
  value: AttemptView,
  state?: {
    readonly context: import("../state/protocol.ts").AttemptState;
    readonly execution: import("../state/protocol.ts").StateExecution;
  },
  record?: string,
): string {
  const skipReason =
    value.skip === undefined ? undefined : `${value.skip.reason}${value.skip.truncated ? " [truncated]" : ""}`;
  return terminal([
    {
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Attempt ${value.locator}`,
      meta: value.verdict ?? value.outcome,
      blocks: [
        ...failedGateBlocks(value, record),
        ...(value.totalCosts === undefined ? [] : totalCostBlocks(value.totalCosts)),
        {
          kind: "keyValue",
          entries: [
            { key: "Experiment", value: value.experimentId },
            { key: "Eval", value: value.evalId },
            { key: "Run", value: value.originRunId },
            ...sourceEntries(value.source),
            { key: "Attempt", value: value.attemptId },
            { key: "Planned attempt", value: value.plannedAttemptId },
            { key: "Outcome", value: value.outcome },
            {
              key: "Verdict",
              value: `${value.verdict ?? "not available"}${value.gradingChange === null || value.gradingChange.verdict.from === (value.verdict ?? null) ? "" : ` (was ${value.gradingChange.verdict.from ?? "not available"})`}`,
            },
            ...(value.verdict === "errored"
              ? [
                  {
                    key: "Verdict kind",
                    value: "execution/environment error (not a product assertion failure)",
                  },
                ]
              : value.verdict === "failed"
                ? [{ key: "Verdict kind", value: "assertion failure" }]
                : value.verdict === "scored" && value.score.state === "complete" && value.score.zeroedByGate === true
                  ? [{ key: "Verdict kind", value: "scored (zeroed by gate)" }]
                  : []),
            ...(skipReason === undefined ? [] : [{ key: "Skip reason", value: skipReason }]),
            ...(state?.execution.bindings.map(({ lineage, origin }) => ({
              key: "State",
              value: `${lineage.name} cohort ${lineage.cohort} · ${origin.kind === "fresh" ? "fresh" : `from ${origin.checkpoint.digest}`} · ${state.context.earlierAttempts} earlier attempts in this sandbox · save ${state.execution.save.status}`,
            })) ?? []),
            ...(value.verdictCauses?.groups.map((group) => ({
              key: "Cause",
              value: `Errored because ${group.count} required assertions are ${group.result}: ${factPhrase(group.failureDetail ?? group.reason ?? "not recorded")} ×${group.count}`,
            })) ?? []),
            ...(value.verdictCauses?.hasMore || value.verdictCauses?.omittedGroupCount
              ? [
                  {
                    key: "Causes preview",
                    value: `${value.verdictCauses.items.length}/${value.verdictCauses.total} entries; ${value.verdictCauses.omittedGroupCount} omitted groups`,
                  },
                ]
              : []),
            ...(value.stoppedAt?.state !== "available" || value.stoppedAt.value === null
              ? []
              : [{ key: "Stopped", value: `Stopped at ${value.stoppedAt.value.label}; later steps did not run` }]),
            {
              key: "Score",
              value: `${score(value.score, value.verdict)}${
                value.gradingChange === null ||
                value.gradingChange.score.from.state === "not-scored" ||
                isDeepStrictEqual(value.gradingChange.score.from, value.gradingChange.score.to)
                  ? ""
                  : ` (was ${score(value.gradingChange.score.from, value.gradingChange.verdict.from ?? undefined)})`
              }`,
            },
          ],
        },
        ...gradingBlocks(value),
        ...attemptDiagnosticBlocks(value, record),
        ...agentInstallBlocks(value.agentInstall),
        {
          meta: undefined,
          attachNext: false,
          kind: "divider",
          title: `assertions ${factPhrase(value.sections.assertions)} · ${value.assertions.entries.length} entries`,
        },
        {
          kind: "keyValue",
          entries: [
            {
              key: "Summary",
              value: `${factPhrase(value.sections.assertions)}; entries: ${value.assertions.entries.length}`,
            },
          ],
        },
        {
          overflow: "truncate",
          kind: "table",
          columns: [
            { maxWidth: 40, header: "Assertion" },
            { maxWidth: 40, header: "Entry ID" },
            { maxWidth: 40, header: "Group" },
          ],
          rows: value.assertions.entries.map((entry) => [
            entry.title,
            entry.entryId,
            entry.groupPath.length === 0 ? "root" : entry.groupPath.join(" / "),
          ]),
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Notes" },
        {
          kind: "keyValue",
          entries: value.notes.map((note) => {
            function noteValue(): string {
              if (note.value === null) return "unavailable";
              if (typeof note.value === "number") return formatNumericUnit(note.value, note.unit);
              return structuredSummary(note.value);
            }
            return { key: note.label, value: noteValue() };
          }),
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Evidence" },
        {
          kind: "keyValue",
          entries: [
            {
              key: "coverage",
              value:
                value.evidenceCoverage.length === 0
                  ? "none"
                  : countedSummaries(value.evidenceCoverage.map(formatAttemptLimitation)).join("; "),
            },
            {
              key: "limitations",
              value:
                value.limitations.length === 0
                  ? "none"
                  : countedSummaries(value.limitations.map(formatAttemptLimitation)).join("; "),
            },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Sections" },
        {
          kind: "keyValue",
          entries: [
            { key: "Source", value: factPhrase(value.sections.sources) },
            { key: "Execution", value: factPhrase(value.sections.trace) },
            { key: "Diagnostics", value: factPhrase(value.sections.diagnostics) },
            { key: "Timing", value: factPhrase(value.sections.timing) },
            { key: "Usage", value: factPhrase(value.sections.usage) },
            { key: "Diff", value: factPhrase(value.sections.diff) },
          ],
        },
      ],
    },
  ]);
}

const GRADING_CAUSES = {
  executed: "made during the execution",
  replayed: "by replaying the recorded execution",
  "judge-only": "by asking the Judge again",
} as const;
const gradingSource = ({ cause, runId }: Pick<AttemptView["grading"], "cause" | "runId">) =>
  cause === "executed" ? GRADING_CAUSES.executed : `regraded in run:${runId} ${GRADING_CAUSES[cause]}`;

/** Where a later grading came from, what it changed, and which other gradings can be opened. */
function gradingBlocks(value: AttemptView): TerminalPanelContentBlock[] {
  const { grading, gradingChange: change, otherGradings } = value;
  const blocks: TerminalPanelContentBlock[] = [];
  const divider = (title: string) => blocks.push({ meta: undefined, attachNext: false, kind: "divider", title });
  const table = (columns: readonly string[], rows: string[][], total: number) => {
    blocks.push({
      overflow: "wrap",
      kind: "table",
      columns: columns.map((header) => ({ maxWidth: 60, header })),
      rows: rows.slice(0, EXAMPLE_LIMIT),
    });
    if (total > EXAMPLE_LIMIT)
      blocks.push({ kind: "keyValue", entries: [{ key: "More", value: `${total - EXAMPLE_LIMIT}; use --json` }] });
  };
  if (grading.cause !== "executed") {
    divider("Grading");
    blocks.push({
      kind: "keyValue",
      entries: [
        { key: "Grading", value: `${grading.gradingId} · ${gradingSource(grading)}` },
        { key: "Compared with", value: change === null ? "deleted grading" : change.base },
      ],
    });
  }
  if (change !== null) {
    divider(`Changed assertions (${change.assertions.length})`);
    const side = (result: (typeof change.assertions)[number]["from"]) =>
      result === null
        ? undefined
        : `${result.result}${result.earned === null ? "" : ` (${fmt(result.earned)} points)`}`;
    const text = ({ change: kind, from, to }: (typeof change.assertions)[number]) =>
      kind === "changed" ? `${side(from)} -> ${side(to)}` : `${kind}: ${side(to ?? from)}`;
    if (change.assertions.length > 0)
      table(
        ["Assertion", "Change"],
        change.assertions.map((item) => [[...item.groupPath, item.title].join(" / "), text(item)]),
        change.assertions.length,
      );
  }
  if (otherGradings.length > 0) {
    divider(`Other gradings (${otherGradings.length})`);
    table(
      ["Attempt", "Verdict", "Source"],
      otherGradings.map((other) => [
        other.locator,
        `${other.verdict ?? "not available"}${other.score.state === "complete" ? ` ${fmt(other.score.earned)}/${fmt(other.score.possible)}` : ""}`,
        gradingSource(other),
      ]),
      otherGradings.length,
    );
  }
  return blocks;
}

const VISIBLE_FAILED_GATES = 5;

function failedGateBlocks(value: AttemptView, record: string | undefined): TerminalPanelContentBlock[] {
  const gates = value.failedGates;
  if (gates === undefined) return [];
  const visible = gates.items.slice(0, VISIBLE_FAILED_GATES);
  const hidden = gates.total - visible.length;
  return [
    {
      meta: undefined,
      attachNext: false,
      kind: "divider",
      title: `${value.verdict === "scored" ? "Score zeroed" : "Failed"} because ${gates.total} gates did not pass`,
    },
    ...visible.flatMap((gate): TerminalPanelContentBlock[] => [
      {
        kind: "keyValue",
        entries: [
          { key: "Gate", value: [...gate.groupPath, gate.label].join(" / ") },
          { key: "Expected", value: gate.expected ?? "not recorded" },
          { key: "Actual", value: gate.actual ?? "not recorded" },
          ...(gate.detail === null ? [] : [{ key: "Detail", value: gate.detail }]),
          ...(gate.truncated ? [{ key: "Preview", value: "truncated; open the evidence for the full text" }] : []),
        ],
      },
      { kind: "command", command: showCommand({ locator: value.locator, id: gate.entryId }, { full: true, record }) },
    ]),
    ...(hidden === 0
      ? []
      : ([
          { kind: "keyValue", entries: [{ key: "More failed gates", value: String(hidden) }] },
          {
            kind: "command",
            command: showCommand({ locator: value.locator, aspect: "assertions" }, { unmet: true, record }),
          },
        ] satisfies TerminalPanelContentBlock[])),
  ];
}

function agentInstallBlocks(install: AttemptView["agentInstall"]): TerminalPanelContentBlock[] {
  if (install.state === "unavailable") {
    return install.reason === "not-recorded" || install.reason === "not-archived"
      ? []
      : [{ kind: "keyValue", entries: [{ key: "Agent install", value: "unavailable (invalid attachment)" }] }];
  }
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: "Agent install" },
    ...install.value.map((fact): TerminalPanelContentBlock => {
      const { agent, version, revision } = fact.identity;
      return {
        kind: "keyValue",
        entries: [
          { key: `${agent}@${version}`, value: `${fact.outcome} (revision ${revision})` },
          ...(fact.outcome === "hit" ? [] : [{ key: "Probe miss", value: fact.probeMissReason }]),
          ...(fact.outcome === "installed" && fact.repairFailureReason !== undefined
            ? [{ key: "Repair failure", value: fact.repairFailureReason }]
            : []),
        ],
      };
    }),
  ];
}

function attemptDiagnosticBlocks(value: AttemptView, record?: string): TerminalPanelContentBlock[] {
  const executionCommand = showCommand({ locator: value.locator, aspect: "execution" }, { record });
  const items = value.diagnostics?.items ?? [];
  const failures = items.filter((item) => item.kind !== "advisory");
  const advisories = items.filter((item) => item.kind === "advisory");
  const blocks: TerminalPanelContentBlock[] = [];
  for (const [title, diagnostics] of [
    ["Failure diagnostics", failures],
    ["Advisories", advisories],
  ] as const) {
    if (diagnostics.length === 0) continue;
    blocks.push({ meta: undefined, attachNext: false, kind: "divider", title });
    for (const diagnostic of diagnostics) {
      blocks.push(
        {
          kind: "keyValue",
          entries: [
            { key: "Phase", value: diagnostic.phase },
            { key: "Reason", value: factPhrase(diagnostic.code) },
            { key: "Error", value: diagnostic.summary },
            ...(diagnostic.summaryTruncated
              ? [{ key: "Summary", value: "partial; open the saved diagnostic for the full text" }]
              : []),
            ...(COMMAND_PHASES.has(diagnostic.phase) ? [{ key: "Command output", value: executionCommand }] : []),
          ],
        },
        {
          kind: "command",
          command: showCommand({ locator: value.locator, id: diagnostic.evidenceId }, { record }),
        },
      );
    }
  }
  if (value.outcome === "errored" && failures.length === 0 && value.verdictCauses === undefined) {
    blocks.unshift(
      { meta: undefined, attachNext: false, kind: "divider", title: "Failure diagnostics" },
      {
        kind: "keyValue",
        entries: [
          {
            key: "Diagnostics",
            value: `unavailable: no recorded failure diagnostic items (${value.diagnostics?.state ?? "not-read"})`,
          },
        ],
      },
      { kind: "command", command: executionCommand },
    );
  }
  if (value.diagnostics?.hasMore)
    blocks.push({ kind: "keyValue", entries: [{ key: "More diagnostics", value: executionCommand }] });
  return blocks;
}

export function renderSources(value: SourcesView): string {
  const blocks: TerminalBlock[] = [
    {
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Captured source ${value.locator}`,
      meta: factPhrase(value.state),
      blocks: [
        {
          kind: "keyValue",
          entries: [
            { key: "State", value: factPhrase(value.state) },
            { key: "Captured items", value: String(value.items.length) },
            {
              key: "Omitted items",
              value: value.hasMore ? String(value.omittedItemCount) : "0",
            },
          ],
        },
      ],
    },
  ];
  for (const item of value.items) {
    blocks.push({
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `${item.path} · ${item.sourceItemId} · ${item.byteLength} bytes`,
      blocks: [
        {
          kind: "keyValue",
          entries: [
            { key: "Bytes", value: String(item.byteLength) },
            { key: "Content", value: factPhrase(item.content.state) },
            ...(item.content.state === "omitted"
              ? [
                  { key: "Reason", value: factPhrase(item.content.reason) },
                  {
                    key: "Byte limit",
                    value: `${item.content.byteLimit}/${item.content.byteLength} retained`,
                  },
                ]
              : []),
          ],
        },
      ],
    });
    if (item.content.state === "available") {
      blocks.push({ kind: "raw", text: item.content.text });
    }
  }
  blocks.push(
    {
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: "Assertion source facts",
      meta: factPhrase(value.assertions.state),
      blocks: [
        {
          kind: "keyValue",
          entries: [
            {
              key: "Source sites",
              value: String(value.assertions.sites.length),
            },
            {
              key: "Omitted source sites",
              value:
                value.assertions.hasMoreSourceSites === true
                  ? String(value.assertions.omittedSourceSiteCount ?? 0)
                  : "0",
            },
          ],
        },
      ],
    },
    {
      kind: "raw",
      text: value.assertions.sites
        .map(
          (site) =>
            `${site.entryId} · ${site.role} · ${sourceRange(site.start, site.end)} · ${
              site.source.state === "mapped"
                ? `mapped · ${site.source.sourceItemId} · ${site.source.sha256}`
                : `unmapped · ${factPhrase(site.source.reason)}`
            }`,
        )
        .join("\n"),
    },
  );
  return terminal(blocks);
}

function sourceRange(
  start: SourcesView["assertions"]["sites"][number]["start"],
  end: SourcesView["assertions"]["sites"][number]["end"],
): string {
  return `start ${start.line}:${start.column} · end ${end.line}:${end.column}`;
}

function safeEventText(text: string): string {
  return Array.from(text)
    .filter((character) => !displayTextHasForbiddenCharacter(character))
    .join("");
}

function displayPreview(text: { readonly preview: string; readonly omittedBytes: number }, eventId: string): string {
  return (
    safeEventText(text.preview) + (text.omittedBytes === 0 ? "" : `\n… (${text.omittedBytes} more bytes, ${eventId})`)
  );
}

function truncateCodeLine(line: string, width: number): string {
  if (stringWidth(line) <= width) return line;
  let text = "";
  let used = 0;
  for (const character of line) {
    const size = charDisplayWidth(character.codePointAt(0)!);
    if (used + size > width - 1) break;
    text += character;
    used += size;
  }
  return `${text}…`;
}

function displayLines(
  block: ExecutionDisplayPreviewBlock | ExecutionDisplayDetailBlock,
  eventId: string,
  width: number,
): string[] {
  const textValue = (text: string | { readonly preview: string; readonly omittedBytes: number }): string =>
    typeof text === "string" ? safeEventText(text) : displayPreview(text, eventId);
  switch (block.kind) {
    case "text":
      return wrapDisplay(textValue(block.text), width);
    case "message": {
      const label = safeEventText(block.speaker ?? block.role);
      const prefix = `${label}: `;
      return wrapDisplay(textValue(block.text), Math.max(4, width - stringWidth(prefix))).map(
        (line, index) => `${index === 0 ? prefix : " ".repeat(stringWidth(prefix))}${line}`,
      );
    }
    case "fields": {
      const labelWidth = Math.max(0, ...block.fields.map((field) => stringWidth(safeEventText(field.label))));
      return block.fields.flatMap((field) => {
        function fieldValue(): string {
          if (typeof field.value === "object" && field.value !== null) return textValue(field.value);
          if (typeof field.value === "string") return safeEventText(field.value);
          return JSON.stringify(field.value);
        }
        return wrapDisplay(fieldValue(), Math.max(4, width - labelWidth - 2)).map(
          (line, index) =>
            `${index === 0 ? padDisplay(safeEventText(field.label), labelWidth) : " ".repeat(labelWidth)}  ${line}`,
        );
      });
    }
    case "code": {
      if (typeof block.text === "string") return safeEventText(block.text).split("\n");
      return [
        ...safeEventText(block.text.preview)
          .split("\n")
          .map((line) => truncateCodeLine(line, width)),
        ...(block.text.omittedBytes === 0 ? [] : [`… (${block.text.omittedBytes} more bytes, ${eventId})`]),
      ];
    }
    case "image":
      return [
        ...wrapDisplay(`[image] ${safeEventText(block.alt)}`, width),
        ...wrapDisplay(`${block.mediaType} · ${block.byteLength} bytes · artifact ${block.artifactId}`, width),
      ];
  }
}

function displayDetailBlocks(block: ExecutionDisplayDetailBlock, locator: string, eventId: string): TerminalBlock[] {
  const lines = displayLines(block, eventId, TERMINAL_OPTIONS.width);
  const blocks: TerminalBlock[] = [{ kind: "raw", text: lines.join("\n") }];
  if (block.kind === "image") {
    blocks.push({ kind: "raw", text: showCommand({ locator, id: block.artifactId }) });
  }
  return blocks;
}

function captureLimitationSummary(value: TraceView["execution"]["limitations"][number]): string {
  switch (value.code) {
    case "capture-failed":
      return "Adapter could not record execution";
    case "capture-interrupted":
      return "Execution recording was interrupted while finishing the Attempt";
    case "collection-cap-reached":
      return `Recording limit reached; at least ${value.omittedAtLeast} entries omitted`;
    case "legacy-source-state":
      return value.message;
  }
}

function traceLiteral(text: string): string {
  return Array.from(text, (character) =>
    displayTextHasForbiddenCharacter(character)
      ? "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0")
      : character,
  ).join("");
}

function traceProvenanceEntries(
  archive: TraceView["execution"]["traces"][number]["archive"],
  index?: TraceView["execution"]["index"],
) {
  return [
    ...(archive === undefined
      ? []
      : [
          { key: "Archive", value: traceLiteral(archive.system + " " + JSON.stringify(archive.locator)) },
          ...(archive.sha256 === undefined ? [] : [{ key: "Archive SHA-256", value: archive.sha256 }]),
          ...(archive.byteLength === undefined ? [] : [{ key: "Archive bytes", value: String(archive.byteLength) }]),
        ]),
    ...(index === undefined ? [] : [{ key: "Index", value: "not-published (historical)" }]),
  ];
}

/** Stored text as recorded; one complete JSON value is indented for reading. */
function storedText(text: string, complete: boolean): string {
  let shown = text;
  if (complete && /^\s*[\[{]/u.test(text)) {
    try {
      shown = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Not one JSON value: show the recorded text.
    }
  }
  return safeEventText(shown);
}

export function renderArtifact(artifact: InspectionSuccessDocumentFor<"attempt.artifact">["artifact"]): string {
  if (artifact.state !== "available") return `Artifact  ${artifact.state}\n`;
  let text: string | undefined;
  const bytes = decodeBase64Bytes(artifact.base64);
  if (isTextMediaType(artifact.mediaType)) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      // The media type is only a label; bytes that are not UTF-8 stay binary.
    }
  }
  const end = artifact.offset + bytes.byteLength;
  return terminal([
    {
      kind: "keyValue",
      entries: [
        { key: "Artifact", value: artifact.artifactId },
        { key: "Name", value: safeEventText(artifact.name) },
        { key: "Media type", value: artifact.mediaType },
        { key: "Bytes", value: String(artifact.byteLength) },
        { key: "SHA-256", value: artifact.sha256 },
        ...(text === undefined || (artifact.offset === 0 && artifact.nextOffset === null)
          ? []
          : [{ key: "Range", value: `${artifact.offset}..${end}` }]),
      ],
    },
    {
      kind: "raw",
      text:
        text === undefined
          ? "Binary content is not shown. Add --output <file> to save it."
          : storedText(text, artifact.offset === 0 && artifact.nextOffset === null),
    },
  ]);
}

export function renderTraceKeys(value: InspectionSuccessDocumentFor<"attempt.trace.keys">): string {
  const rows = value.rows.map((row) => {
    switch (row.kind) {
      case "event":
        return traceLiteral(JSON.stringify(row.key)) + "  " + row.eventId;
      case "evidence":
        return (
          "  " +
          traceLiteral(JSON.stringify(row.eventKey)) +
          "  " +
          traceLiteral(JSON.stringify(row.key)) +
          "  " +
          row.evidenceId
        );
      case "missing":
        return traceLiteral(JSON.stringify(row.key)) + "  missing";
    }
  });
  return terminal([
    { kind: "keyValue", entries: traceProvenanceEntries(undefined, value.index) },
    { kind: "raw", text: rows.length === 0 ? "No event keys recorded." : rows.join("\n") },
  ]);
}

function traceOutlineRows({ execution }: TraceView) {
  const scopes = execution.scopeItems ?? [];
  let scopeIndex = 0;
  const rows: Array<
    | { readonly kind: "event"; readonly event: TraceView["execution"]["events"][number] }
    | NonNullable<TraceView["execution"]["scopeItems"]>[number]
  > = [];
  for (let i = 0; i <= execution.events.length; i += 1) {
    while (scopes[scopeIndex]?.beforeEvent === i) {
      const scope = scopes[scopeIndex];
      if (scope !== undefined) rows.push(scope);
      scopeIndex += 1;
    }
    const event = execution.events[i];
    if (event !== undefined) rows.push({ kind: "event", event });
  }
  return rows;
}

export function renderTrace(value: TraceView, record?: string): string {
  const blocks: TerminalBlock[] = [
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Execution ${value.locator}`,
      blocks: [],
    },
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: "Generic execution traces",
      blocks: [
        {
          kind: "keyValue",
          entries: [
            { key: "Capture", value: factPhrase(value.execution.state) },
            ...traceProvenanceEntries(undefined, value.execution.index),
            { key: "Traces", value: String(value.execution.traces.length) },
            {
              key: "Events",
              value: `${value.execution.events.length} shown; ${value.execution.omittedEventCount} remaining in this selection`,
            },
            {
              key: "Page",
              value: value.execution.hasMore
                ? value.execution.omittedEventCount > 0
                  ? "more events available"
                  : "more trace items available"
                : "end of selected events",
            },
            ...(value.execution.continuation === undefined
              ? []
              : [{ key: "Continuation", value: value.execution.continuation }]),
          ],
        },
        {
          kind: "table",
          columns: [{ maxWidth: 40, header: "Capture limitation" }],
          rows: countedSummaries(
            value.execution.limitations.map((limitation) => safeEventText(captureLimitationSummary(limitation))),
          ).map((limitation) => [limitation]),
          overflow: "wrap",
        },
        ...value.execution.traces.flatMap<TerminalPanelContentBlock>((trace) => [
          { meta: undefined, attachNext: false, kind: "divider", title: `Trace ${safeEventText(trace.sourceTraceId)}` },
          {
            kind: "keyValue",
            entries: [
              { key: "Trace ID", value: trace.traceId },
              { key: "Schema", value: safeEventText(trace.schema.id) },
              { key: "Producer collection", value: factPhrase(trace.collection.state) },
              { key: "Recorded events", value: String(trace.eventCount) },
              ...(trace.scopeCount === undefined ? [] : [{ key: "Recorded scopes", value: String(trace.scopeCount) }]),
              ...(trace.evidenceCount === undefined
                ? []
                : [{ key: "Recorded evidence", value: String(trace.evidenceCount) }]),
              ...traceProvenanceEntries(trace.archive),
            ],
          },
          {
            kind: "table",
            columns: [{ maxWidth: 40, header: "Recording limitation" }],
            rows: countedSummaries(
              trace.collection.limitations.map((limitation) =>
                safeEventText(
                  limitation.code === "niceeval.trace-stream-cut"
                    ? limitation.code + " · " + limitation.message
                    : limitation.message,
                ),
              ),
            ).map((message) => [message]),
            overflow: "wrap",
          },
        ]),
        { meta: undefined, attachNext: false, kind: "divider", title: "Event page" },
        ...traceOutlineRows(value).flatMap<TerminalPanelContentBlock>((row) => {
          if (row.kind === "scope") {
            return [
              {
                kind: "keyValue",
                entries: [
                  { key: "Scope", value: safeEventText(row.scope.label) },
                  { key: "Scope ID", value: safeEventText(row.scope.scopeId) },
                  { key: "Boundary", value: safeEventText(JSON.stringify(row.scope.boundary)) },
                ],
              },
            ];
          }
          const { event } = row;
          if (
            event.source.id === "niceeval.simulated-user" &&
            value.conversation.turns.some((turn) =>
              event.scopeMemberships.some((scope) => scope.scopeId === turn.turnId && scope.state === "included"),
            )
          )
            return [];
          return [
            { meta: undefined, attachNext: false, kind: "divider", title: safeEventText(event.type) },
            {
              kind: "keyValue",
              entries: [
                { key: "Event ID", value: event.eventId },
                { key: "Actor", value: safeEventText(event.actor?.label ?? event.actor?.id ?? "not recorded") },
                { key: "Source", value: safeEventText(event.source.id) },
                ...(event.time === undefined
                  ? []
                  : [
                      {
                        key: "Time",
                        value: safeEventText(`${event.time.clockId}: ${event.time.value} ${event.time.unit}`),
                      },
                    ]),
                ...(event.outcome === undefined ? [] : [{ key: "Outcome", value: event.outcome }]),
                { key: "Summary", value: safeEventText(event.summary) },
              ],
            },
            ...(event.display.state === "absent"
              ? []
              : event.display.blocks.map(
                  (block): TerminalPanelContentBlock => ({
                    kind: "command",
                    command: displayLines(
                      block,
                      event.eventId,
                      panelContentWidth(TERMINAL_OPTIONS.width, TERMINAL_OPTIONS.mode),
                    ).join("\n"),
                  }),
                )),
          ];
        }),
      ],
    },
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Conversation · ${factPhrase(value.conversation.state)}`,
      blocks: [
        {
          kind: "keyValue",
          entries: [
            {
              key: "Turns",
              value: boundedPreview(
                value.conversation.turns.length,
                value.conversation.turnsTruncated,
                value.conversation.omittedTurnCount,
              ),
            },
            {
              key: "Items",
              value: boundedPreview(
                value.conversation.itemCount,
                value.conversation.itemsTruncated,
                value.conversation.omittedItemCount,
              ),
            },
            {
              key: "Limitations",
              value: boundedPreview(
                value.conversation.limitations.length,
                value.conversation.limitationsTruncated,
                value.conversation.omittedLimitationCount,
              ),
            },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
        limitationTable(value.conversation.limitations),
      ],
    },
  ];
  for (const turn of value.conversation.turns) {
    blocks.push({
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Turn ${turn.turnId}`,
      meta: turn.outcome,
      blocks: [
        {
          kind: "keyValue",
          entries: [
            { key: "Sequence", value: String(turn.sequence) },
            { key: "Items", value: String(turn.items.length) },
          ],
        },
      ],
    });
    for (const item of turn.items) blocks.push(...traceItemBlocks(item));
    for (const event of value.execution.events.filter(
      (event) =>
        event.source.id === "niceeval.simulated-user" &&
        event.scopeMemberships.some((scope) => scope.scopeId === turn.turnId && scope.state === "included"),
    )) {
      blocks.push({
        meta: undefined,
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: "Simulated user",
        blocks: [
          {
            kind: "keyValue",
            entries: [
              { key: "Event ID", value: event.eventId },
              { key: "Summary", value: safeEventText(event.summary) },
              ...event.evidence.map((evidence) => ({
                key: "Audit",
                value: showCommand({ locator: value.locator, id: evidence.evidenceId }),
              })),
            ],
          },
          ...(event.display.state === "absent"
            ? []
            : event.display.blocks.map(
                (block): TerminalPanelContentBlock => ({
                  kind: "command",
                  command: displayLines(
                    block,
                    event.eventId,
                    panelContentWidth(TERMINAL_OPTIONS.width, TERMINAL_OPTIONS.mode),
                  ).join("\n"),
                }),
              )),
        ],
      });
    }
  }
  blocks.push({
    meta: undefined,
    footerCommand: undefined,
    capWidth: true,
    kind: "panel",
    title: `Commands · ${factPhrase(value.commands.state)}`,
    blocks: [
      {
        kind: "keyValue",
        entries: [
          {
            key: "Items",
            value: boundedPreview(
              value.commands.items.length,
              value.commands.hasMore,
              value.commands.omittedCommandCount,
            ),
          },
          {
            key: "Limitations",
            value: boundedPreview(
              value.commands.limitations.length,
              value.commands.limitationsTruncated,
              value.commands.omittedLimitationCount,
            ),
          },
        ],
      },
      { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
      limitationTable(value.commands.limitations),
      { meta: undefined, attachNext: false, kind: "divider", title: "Command outline" },
      {
        overflow: "truncate",
        kind: "table",
        columns: [
          { maxWidth: 40, header: "Command ID" },
          { maxWidth: 40, header: "Phase" },
          { maxWidth: 40, header: "Outcome" },
        ],
        rows: value.commands.items.map((command) => [
          command.commandId,
          command.phase,
          commandOutcome(command.outcome, command.checked),
        ]),
      },
    ],
  });
  blocks.push({
    meta: undefined,
    footerCommand: undefined,
    capWidth: true,
    kind: "panel",
    title: `Diagnostics · ${factPhrase(value.diagnostics.state)}`,
    blocks: [
      {
        kind: "keyValue",
        entries: [
          {
            key: "Items",
            value: boundedPreview(
              value.diagnostics.items.length,
              value.diagnostics.hasMore,
              value.diagnostics.omittedDiagnosticCount,
            ),
          },
          {
            key: "Limitations",
            value: boundedPreview(
              value.diagnostics.limitations.length,
              value.diagnostics.limitationsTruncated,
              value.diagnostics.omittedLimitationCount,
            ),
          },
        ],
      },
      { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
      limitationTable(value.diagnostics.limitations),
      { meta: undefined, attachNext: false, kind: "divider", title: "Diagnostic outline" },
      {
        kind: "table",
        columns: [
          { maxWidth: 40, header: "Diagnostic ID" },
          { maxWidth: 40, header: "Phase" },
          { maxWidth: 40, header: "Kind" },
          { maxWidth: 40, header: "Code" },
          { maxWidth: 40, header: "Summary" },
        ],
        rows: value.diagnostics.items.map((diagnostic) => [
          diagnostic.diagnosticId,
          diagnostic.phase,
          diagnostic.kind,
          diagnostic.code,
          diagnostic.summary,
        ]),
        overflow: "wrap",
      },
      ...value.diagnostics.items
        .filter((diagnostic) => diagnostic.code === "cache-degraded")
        .flatMap((diagnostic): TerminalPanelContentBlock[] => [
          { kind: "keyValue", entries: [{ key: "Cache degradation", value: diagnostic.summary }] },
          { kind: "command", command: showCommand({ locator: value.locator, id: diagnostic.evidenceId }, { record }) },
        ]),
    ],
  });
  blocks.push(
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: "Stable identities",
      blocks: [],
    },
    {
      kind: "raw",
      text: [
        ...value.execution.events.flatMap((event) => [
          `event ${event.eventId}`,
          ...event.evidence.map((evidence) => `  evidence ${evidence.evidenceId}`),
        ]),
        ...value.identities.itemIds.map((id) => `item ${id}`),
        ...value.identities.toolOccurrenceIds.map((id) => `tool occurrence ${id}`),
        ...value.identities.commandIds.map((id) => `command ${id}`),
      ].join("\n"),
    },
  );
  return terminal(blocks);
}

function boundedPreview(shown: number, truncated: boolean, omitted: number): string {
  return `${shown} shown; ${truncated ? `bounded preview, ${omitted} omitted` : "complete preview, 0 omitted"}`;
}

type ProjectionLimitation =
  | TimingView["limitations"][number]
  | TraceView["conversation"]["limitations"][number]
  | TraceView["diagnostics"]["limitations"][number];

function limitationTable(
  limitations: readonly ProjectionLimitation[],
): TerminalPanelContentBlock & { readonly kind: "table" } {
  return {
    kind: "table",
    columns: [{ maxWidth: 40, header: "Limitation" }],
    rows: countedSummaries(limitations.map(formatProjectionLimitation)).map((limitation) => [limitation]),
    overflow: "wrap",
  };
}

function projectionLimitationTable(
  limitations: readonly ProjectionLimitation[],
): TerminalPanelContentBlock & { readonly kind: "table" } {
  return limitationTable(limitations);
}

function formatProjectionLimitation(value: ProjectionLimitation): string {
  if ("issue" in value) return `invalid projection; ${value.issue}`;
  if ("source" in value) {
    if (value.source === "agent-turns") {
      return `Agent turns; turn ${value.turnId}; ${factPhrase(value.channel)}; ${factPhrase(value.state)}; ${factPhrase(value.reason)}`;
    }
    if (value.source === "archive") return "Archive; the conversation was not collected completely";
    const details = value.limitations.map(formatProjectionLimitation).join("; ");
    return `${factPhrase(value.source)}; ${factPhrase(value.state)}${details.length === 0 ? "" : `; ${details}`}`;
  }
  switch (value.code) {
    case "capture-failed":
    case "capture-interrupted":
      return `${factPhrase(value.code)}; stage ${value.stage}; target ${value.target}`;
    case "collection-cap-reached":
    case "unsupported-input":
      return `${factPhrase(value.code)}; target ${value.target}; omitted at least ${value.omittedAtLeast}`;
    case "text-truncated":
    case "redacted":
    case "invalid-utf8-replaced":
    case "unsafe-control-stripped":
      return `${factPhrase(value.code)}; target ${value.target}; replaced or omitted ${value.replacementOrOmittedCount}`;
  }
}

type UsageLimitation = UsageView["limitations"][number];

function formatUsageLimitation(value: UsageLimitation): string {
  if ("issue" in value) return value.issue;
  if ("source" in value) {
    return `${factPhrase(value.source)}; turn ${value.turnId}; ${factPhrase(value.channel)}; ${factPhrase(value.state)}; ${factPhrase(value.reason)}`;
  }
  return formatProjectionLimitation(value);
}

function commandPreviewText(command: Extract<TraceItem, { readonly kind: "tool-call" }>["command"]): string {
  if (command.kind !== "command" || command.state !== "available") {
    return toolCommandText(command);
  }
  const via = normalizationSuffix(command.normalization);
  return command.argv.omittedBytes === 0
    ? `${command.argv.preview}${via}`
    : `${command.argv.preview}… (+${command.argv.omittedBytes} bytes, full argv evidence ${command.argv.evidenceId})${via}`;
}

function traceItemBlocks(item: TraceItem): readonly TerminalBlock[] {
  const entries: { key: string; value: string }[] = [
    { key: "Kind", value: factPhrase(item.kind) },
    { key: "Sequence", value: String(item.sequence) },
  ];
  let content: string | undefined;
  switch (item.kind) {
    case "message":
      entries.push({ key: "Role", value: item.role });
      content = item.text;
      break;
    case "tool-call":
      entries.push(
        { key: "Tool", value: item.tool },
        { key: "Command", value: commandPreviewText(item.command) },
        {
          key: "Tool occurrence",
          value: item.toolOccurrenceId ?? "not recorded",
        },
      );
      content = recordedTextSummary(item.input);
      break;
    case "tool-result":
      entries.push(
        { key: "Outcome", value: item.outcome },
        {
          key: "Tool occurrence",
          value: item.toolOccurrenceId ?? "not recorded",
        },
      );
      content = recordedTextSummary(item.output);
      break;
    case "thinking-summary":
    case "compaction":
    case "context-injection":
      content = item.summary;
      break;
    case "subagent":
      entries.push({ key: "State", value: factPhrase(item.state) }, { key: "Label", value: item.label });
      content = item.summary;
      break;
    case "input-request":
      entries.push({ key: "State", value: factPhrase(item.state) });
      content = `Prompt: ${item.prompt}\nResponse: ${item.response ?? "not recorded"}`;
      break;
    case "other":
      entries.push({ key: "Type", value: factPhrase(item.type) });
      content = item.summary;
      break;
    case "skill-load":
    case "conversation-error":
      entries.push({ key: "Reason", value: factPhrase(item.code) });
      content = item.summary;
      break;
  }
  return [
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Item ${item.itemId}`,
      blocks: [{ kind: "keyValue", entries }],
    },
    ...(content === undefined ? [] : [{ kind: "raw" as const, text: content }]),
  ];
}

export function renderTraceDetail(value: TraceDetailView): string {
  const body = value.body;
  const heading: TerminalBlock = {
    footerCommand: undefined,
    capWidth: true,
    kind: "panel",
    title: `Execution detail ${value.locator}`,
    meta: `${value.kind} ${value.stableId}`,
    blocks: [],
  };
  if (body.kind === "diagnostic")
    return terminal([heading, { kind: "raw", text: `${body.phase} · ${body.code}\n${body.summary}` }]);
  if (body.kind === "execution-event") {
    return terminal([
      heading,
      {
        meta: undefined,
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: `${safeEventText(body.event.type)} · ${body.event.eventId}`,
        blocks: [
          {
            kind: "keyValue",
            entries: [
              { key: "Trace", value: body.event.traceId },
              ...traceProvenanceEntries(body.archive, body.index),
              { key: "Source", value: safeEventText(body.event.source.id) },
              { key: "Native event ID", value: safeEventText(body.event.source.eventId ?? "not recorded") },
              {
                key: "Client sequence",
                value: body.event.source.sequence === undefined ? "not recorded" : String(body.event.source.sequence),
              },
              { key: "Actor", value: safeEventText(body.event.actor?.id ?? "not recorded") },
              {
                key: "Time",
                value:
                  body.event.time === undefined
                    ? "not recorded"
                    : safeEventText(`${body.event.time.value} ${body.event.time.unit} (${body.event.time.clockId})`),
              },
              { key: "Outcome", value: body.event.outcome ?? "not recorded" },
              { key: "Summary", value: safeEventText(body.event.summary) },
              { key: "Evidence", value: String(body.evidence.length) },
            ],
          },
        ],
      },
      ...(body.event.display ?? []).flatMap((block) => displayDetailBlocks(block, value.locator, body.event.eventId)),
      { meta: undefined, attachNext: false, kind: "divider", title: "Event" },
      {
        kind: "keyValue",
        entries: [
          { key: "Payload", value: safeEventText(structuredSummary(body.event.payload ?? null)) },
          { key: "Relationships", value: String(body.event.links.length) },
          { key: "Scopes", value: String(body.event.scopeMemberships.length) },
        ],
      },
      ...body.evidence.flatMap((evidence): readonly TerminalBlock[] => [
        {
          footerCommand: undefined,
          capWidth: true,
          kind: "panel",
          title: `${safeEventText(evidence.label)} · ${evidence.evidenceId}`,
          meta: evidence.truncated ? "preview" : "complete",
          blocks: [
            {
              kind: "keyValue",
              entries: [
                { key: "Artifact", value: evidence.artifactId },
                { key: "Pointer", value: safeEventText(evidence.pointer) },
                { key: "Bytes", value: String(evidence.targetByteLength) },
                { key: "Target SHA-256", value: evidence.targetSha256 },
                { key: "Next offset", value: evidence.nextOffset === null ? "complete" : String(evidence.nextOffset) },
              ],
            },
          ],
        },
        { kind: "raw", text: safeEventText(recordedTextSummary(executionEvidenceText(evidence.base64))) },
      ]),
    ]);
  }
  if (body.kind === "execution-evidence") {
    return terminal([
      heading,
      {
        meta: undefined,
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: `${safeEventText(body.label)} · ${body.evidenceId}`,
        blocks: [
          {
            kind: "keyValue",
            entries: [
              { key: "Trace", value: body.traceId },
              ...traceProvenanceEntries(body.archive, body.index),
              { key: "Event", value: body.eventId },
              { key: "Artifact", value: body.artifactId },
              { key: "Pointer", value: safeEventText(body.pointer) },
              { key: "Range", value: `${body.offset}..${body.nextOffset ?? body.targetByteLength}` },
              { key: "Target SHA-256", value: body.targetSha256 },
            ],
          },
        ],
      },
      {
        kind: "raw",
        text: storedText(executionEvidenceText(body.base64), body.offset === 0 && body.nextOffset === null),
      },
    ]);
  }
  if (body.kind === "turn") return terminal([heading, ...body.items.flatMap((item) => traceDetailItemBlocks(item))]);
  if (body.kind === "item") {
    return terminal([heading, ...traceDetailItemBlocks(body.item)]);
  }
  if (body.kind === "tool-occurrence") {
    return terminal([
      heading,
      {
        meta: undefined,
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: "Occurrence turns",
        blocks: [
          {
            kind: "keyValue",
            entries: [
              {
                key: "Call",
                value:
                  body.turn.call === null
                    ? "not recorded"
                    : `${body.turn.call.turnId}; sequence ${body.turn.call.sequence}; ${body.turn.call.outcome}`,
              },
              {
                key: "Result",
                value:
                  body.turn.result === null
                    ? "not recorded"
                    : `${body.turn.result.turnId}; sequence ${body.turn.result.sequence}; ${body.turn.result.outcome}`,
              },
            ],
          },
        ],
      },
      ...(body.call === null
        ? [
            {
              footerCommand: undefined,
              capWidth: true,
              kind: "panel" as const,
              title: "Call",
              meta: "not recorded",
              blocks: [],
            },
          ]
        : traceDetailItemBlocks(body.call, "Call")),
      ...(body.result === null
        ? [
            {
              footerCommand: undefined,
              capWidth: true,
              kind: "panel" as const,
              title: "Result",
              meta: "not recorded",
              blocks: [],
            },
          ]
        : traceDetailItemBlocks(body.result, "Result")),
    ]);
  }
  return terminal([
    heading,
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Command ${body.commandId}`,
      blocks: [
        {
          kind: "keyValue",
          entries: [
            { key: "Invocation", value: commandInvocation(body.invocation) },
            {
              key: "Working directory",
              value: workingDirectory(body.workingDirectory),
            },
            { key: "Outcome", value: commandOutcome(body.outcome, body.checked) },
            { key: "Turn", value: body.turnId ?? "not recorded" },
            { key: "Phase", value: body.phase },
            { key: "Sequence", value: String(body.sequence) },
          ],
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "stdout" },
        streamMetadata(body.stdout),
        { meta: undefined, attachNext: false, kind: "divider", title: "stderr" },
        streamMetadata(body.stderr),
      ],
    },
    { kind: "raw", text: body.stdout.text },
    { kind: "raw", text: body.stderr.text },
  ]);
}

function executionEvidenceText(base64: string): string {
  return new TextDecoder("utf-8").decode(decodeBase64Bytes(base64));
}

type TraceDetailItem = Extract<TraceDetailView["body"], { readonly kind: "item" }>["item"];

function traceDetailItemBlocks(item: TraceDetailItem, title = `Item ${item.itemId}`): readonly TerminalBlock[] {
  const entries: { key: string; value: string }[] = [
    { key: "Item ID", value: item.itemId },
    { key: "Kind", value: factPhrase(item.kind) },
    { key: "Turn", value: item.turnId },
    { key: "Turn sequence", value: String(item.turnSequence) },
    { key: "Turn outcome", value: item.turnOutcome },
    { key: "Session", value: item.sessionId ?? "not recorded" },
    { key: "Event", value: item.eventId ?? "not recorded" },
    {
      key: "Sequence",
      value: item.sequence === undefined ? "not recorded" : String(item.sequence),
    },
  ];
  for (const [field, value] of Object.entries(item)) {
    if (
      field.endsWith("Truncation") &&
      value !== undefined &&
      value !== null &&
      typeof value === "object" &&
      "retainedBytes" in value
    ) {
      entries.push({
        key: field.slice(0, -"Truncation".length),
        value: `Truncated; ${value.retainedBytes} retained bytes${"originalBytes" in value ? `; ${value.originalBytes} original bytes` : "; original bytes unknown"}`,
      });
    }
  }
  let content: string | undefined;
  switch (item.kind) {
    case "message":
      entries.push({ key: "Role", value: item.role });
      content = item.text;
      break;
    case "tool-call":
      entries.push(
        { key: "Tool", value: item.tool },
        { key: "Command", value: toolCommandText(item.command) },
        ...("content" in item.command ? [{ key: "Full argv evidence", value: item.command.content.evidenceId }] : []),
        {
          key: "Tool occurrence",
          value: item.toolOccurrenceId ?? "not recorded",
        },
      );
      content = recordedTextSummary(item.input);
      break;
    case "tool-result":
      entries.push(
        { key: "Outcome", value: item.outcome },
        {
          key: "Tool occurrence",
          value: item.toolOccurrenceId ?? "not recorded",
        },
      );
      content = recordedTextSummary(item.output);
      break;
    case "thinking-summary":
    case "compaction":
    case "context-injection":
      content = item.summary;
      break;
    case "subagent":
      entries.push({ key: "State", value: factPhrase(item.state) }, { key: "Label", value: item.label });
      content = item.summary;
      break;
    case "input-request":
      entries.push({ key: "State", value: factPhrase(item.state) });
      content = `Prompt: ${item.prompt}\nResponse: ${item.response ?? "not recorded"}`;
      break;
    case "other":
      entries.push({ key: "Type", value: factPhrase(item.type) });
      content = item.summary;
      break;
    case "skill-load":
    case "conversation-error":
      entries.push({ key: "Reason", value: factPhrase(item.code) });
      content = item.summary;
      break;
  }
  return [
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title,
      blocks: [{ kind: "keyValue", entries }],
    },
    ...(content === undefined ? [] : [{ kind: "raw" as const, text: content }]),
  ];
}

type CommandDetail = Extract<TraceDetailView["body"], { readonly kind: "command" }>;

function streamMetadata(stream: CommandDetail["stdout"]): TerminalPanelContentBlock & { readonly kind: "keyValue" } {
  return {
    kind: "keyValue",
    entries: [
      { key: "Retained bytes", value: String(stream.retainedBytes) },
      { key: "Total safe UTF-8 bytes", value: String(stream.totalSafeUtf8Bytes) },
      { key: "SHA-256", value: stream.sha256 },
      { key: "Truncation", value: factPhrase(stream.truncation.state) },
      {
        key: "Omitted safe UTF-8 bytes",
        value: String(stream.truncation.omittedSafeUtf8Bytes),
      },
    ],
  };
}

function commandInvocation(value: CommandDetail["invocation"]): string {
  return value.kind === "shell" ? value.command : [value.executable, ...value.arguments].join(" ");
}

function workingDirectory(value: CommandDetail["workingDirectory"]): string {
  return value.kind === "project-relative" ? value.path : value.kind;
}

const COMMAND_PHASES: ReadonlySet<string> = new Set(["sandbox.prepare", "sandbox.command", "agent.install"]);

function commandOutcome(value: CommandDetail["outcome"], checked: boolean | undefined): string {
  if (value.kind === "exited") {
    if (value.exitCode === 0 || checked === undefined) return `exited; code ${value.exitCode}`;
    return `${checked ? "failed" : "observed"}; exit code ${value.exitCode}`;
  }
  return `${factPhrase(value.kind)}; ${factPhrase(value.reason)}`;
}

export function renderTiming(
  value: TimingView,
  stdout: { readonly isTTY: boolean; readonly columns: number | undefined },
): string {
  const piped = !stdout.isTTY;
  const headers = piped
    ? [
        "Activity ID",
        "Parent",
        "Turn",
        "Phase",
        "Label",
        "Assertion ID",
        "Assertion",
        "Transmission",
        "Start",
        "Duration",
        "Outcome",
      ]
    : ["Phase", "Label", "Duration", "Outcome"];
  const rows = value.activities.map((activity) =>
    piped
      ? [
          activity.activityId,
          activity.parentActivityId ?? "none",
          activity.turnId ?? "none",
          activity.phase,
          activity.label,
          activity.entryId ?? "none",
          activity.assertionLabel ?? "none",
          activity.transmissionOrdinal === undefined ? "none" : String(activity.transmissionOrdinal),
          `${fmt(activity.startOffsetMs)} ms`,
          `${fmt(activity.durationMs)} ms`,
          activity.outcome,
        ]
      : [
          activity.phase,
          [
            activity.label,
            activity.assertionLabel,
            activity.transmissionOrdinal === undefined ? undefined : `attempt ${activity.transmissionOrdinal}`,
          ]
            .filter(Boolean)
            .join(" · "),
          `${fmt(activity.durationMs)} ms`,
          activity.outcome,
        ],
  );
  const widths = headers.map((header, index) =>
    Math.max(stringWidth(header), ...rows.map((row) => stringWidth(row[index]!))),
  );
  const width = piped
    ? Math.max(80, widths.reduce((sum, size) => sum + size, 0) + 2 * headers.length)
    : stdout.columns || TERMINAL_OPTIONS.width;
  const failedActivities = value.activities.filter((activity) => activity.outcome === "failed");
  return renderTerminal(
    [
      {
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: `Timing ${value.locator}`,
        meta: factPhrase(value.state),
        blocks: [
          {
            kind: "keyValue",
            entries: [
              { key: "State", value: factPhrase(value.state) },
              ...(value.totalDurationMs === undefined
                ? []
                : [
                    {
                      key: "Total duration",
                      value: value.totalDurationMs === null ? "unknown" : `${fmt(value.totalDurationMs)} ms`,
                    },
                  ]),
              { key: "Activities", value: String(value.activities.length) },
              {
                key: "Omitted activities",
                value: value.hasMore ? String(value.omittedActivityCount) : "0",
              },
              { key: "Limitations", value: String(value.limitations.length) },
              ...(value.continuation === undefined
                ? []
                : [
                    {
                      key: "Next",
                      value: showCommand(
                        { locator: value.locator, aspect: "timing" },
                        { continuation: value.continuation },
                      ),
                    },
                  ]),
            ],
          },
          { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
          projectionLimitationTable(value.limitations),
          { meta: undefined, attachNext: false, kind: "divider", title: "Activities" },
          {
            kind: "table",
            columns: headers.map((header, index) => ({ header, maxWidth: widths[index] })),
            rows,
            overflow: "wrap",
          },
          ...(failedActivities.length > 0
            ? [
                { meta: undefined, attachNext: false, kind: "divider" as const, title: "Failed activities" },
                ...failedActivities.map((activity) => ({
                  kind: "keyValue" as const,
                  entries: [
                    { key: "Activity", value: activity.label },
                    { key: "Phase", value: activity.phase },
                    ...(activity.assertionLabel === undefined
                      ? []
                      : [{ key: "Assertion", value: activity.assertionLabel }]),
                    { key: "Duration", value: `${fmt(activity.durationMs)} ms` },
                  ],
                })),
              ]
            : []),
        ],
      },
    ],
    { ...TERMINAL_OPTIONS, width },
  );
}

type UsageTotals = UsageView["totals"];

const missingUsage = (state: string): string => (state === "not-archived" ? "not archived" : "not recorded");

function numericUsageTotal(total: UsageTotals["inputTokens"], missing: string): string {
  return `${total.value === null ? missing : fmt(total.value)} (${total.state}; ${total.observationCount} observations)`;
}

function usageTotalEntries(
  totals: UsageTotals,
  state: string,
): readonly { readonly key: string; readonly value: string }[] {
  const missing = missingUsage(state);
  return [
    { key: "Input tokens", value: numericUsageTotal(totals.inputTokens, missing) },
    ...(totals.inputTotalTokens === undefined
      ? []
      : [{ key: "Input including cache", value: numericUsageTotal(totals.inputTotalTokens, missing) }]),
    { key: "Output tokens", value: numericUsageTotal(totals.outputTokens, missing) },
    { key: "Requests", value: numericUsageTotal(totals.requests, missing) },
    totals.costs === undefined
      ? {
          key: "Provider costs",
          value: `${totals.providerCosts?.state ?? "unavailable"}; ${totals.providerCosts?.observationCount ?? 0} observations${
            (totals.providerCosts?.values.length ?? 0) === 0
              ? "; no recorded values"
              : `; ${totals
                  .providerCosts!.values.map(
                    (cost) => `${cost.value} ${cost.currency} (${cost.observationCount} observations)`,
                  )
                  .join("; ")}`
          }`,
        }
      : {
          key: "Application cost",
          value: `${totals.costs.state}${totals.costs.state === "partial" ? "; known subtotal" : ""}; ${totals.costs.source ?? "unknown"}; ${
            totals.costs.values.length === 0
              ? state === "not-archived"
                ? "no value in the archive"
                : `0/${totals.costs.totalCalls} covered calls; no recorded values`
              : totals.costs.values
                  .map((cost) =>
                    totals.costs!.totalCalls === 0
                      ? `${cost.value} ${cost.currency} (${cost.source}; calls not archived)`
                      : `${cost.value} ${cost.currency} (${cost.coveredCalls}/${totals.costs!.totalCalls} covered calls; ${cost.source}; ${cost.estimatedCalls} estimated)`,
                  )
                  .join("; ")
          }`,
        },
  ];
}

function estimatedCostRangeEntry({ currency, lower, upper }: NonNullable<UsageView["totalCosts"]["estimatedRange"]>) {
  return { key: "Estimated cost range (covered usage)", value: `${currency} ${lower}–${upper}` };
}

function totalCostBlocks(costs: UsageView["totalCosts"]): readonly TerminalPanelContentBlock[] {
  const complete = costs.state === "complete";
  const reasons = {
    "no-pricing-profile": "No applicable prices for recorded model token usage",
    "provider-cost-not-reported": "Provider cost or priceable call evidence was not reported",
    "token-buckets-incomplete": "Sealed prices lack required token buckets",
    "observed-usage-cost-incomplete": "Application usage observed. Physical call ledger and complete cost are missing",
    "usage-not-recorded": "Usage was not recorded completely",
    "not-archived": "Cost was not known completely when the Run was archived",
  };
  const models = [...new Set(costs.gaps.flatMap((gap) => gap.models))].sort();
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: complete ? "Total costs" : "Known subtotal" },
    {
      kind: "keyValue",
      entries: [
        { key: "Cost coverage", value: complete ? "Complete" : "Incomplete" },
        ...(costs.simulatedUser === undefined
          ? []
          : [
              {
                key: "simulated-user",
                value: `${costs.simulatedUser.amountUSD === null ? "Unpriced" : `USD ${costs.simulatedUser.amountUSD}`} · ${costs.simulatedUser.calls} requests · ${costs.simulatedUser.state}`,
              },
              ...(costs.simulatedUser.builtinCatalogCalls === undefined
                ? []
                : [
                    {
                      key: "Built-in catalog estimate",
                      value: `${costs.simulatedUser.builtinCatalogCalls} simulated-user calls`,
                    },
                  ]),
            ]),
        ...(costs.missingSources.length === 0
          ? []
          : [{ key: "Missing sources", value: costs.missingSources.join(", ") }]),
        ...costs.gaps.map((gap) => ({
          key: gap.source,
          value:
            gap.reason === "no-pricing-profile"
              ? `${reasons[gap.reason]} (${gap.totalModelCount} models)${gap.models.length === 0 ? "" : ` · ${gap.models.join(", ")}`}`
              : reasons[gap.reason],
        })),
        ...(costs.values.length === 0
          ? [{ key: "Amount", value: complete ? "No recorded charges" : "Unavailable" }]
          : []),
      ],
    },
    ...(costs.values.length === 0
      ? []
      : [
          {
            kind: "table" as const,
            columns: [
              { maxWidth: 40, header: "Currency" },
              { maxWidth: 40, header: complete ? "Total" : "Known subtotal" },
              { maxWidth: 40, header: "Source" },
            ],
            rows: costs.values.map((cost) => [cost.currency, cost.value, cost.source]),
            overflow: "wrap" as const,
          },
        ]),
    ...(costs.estimatedRange === undefined
      ? []
      : [{ kind: "keyValue" as const, entries: [estimatedCostRangeEntry(costs.estimatedRange)] }]),
    ...(models.length === 0
      ? []
      : [
          {
            meta: undefined,
            attachNext: false,
            kind: "divider" as const,
            title: `Pricing: add prices for ${models.join(", ")} to defineConfig({ pricing })`,
          },
          {
            meta: undefined,
            attachNext: false,
            kind: "divider" as const,
            title: "Pricing: https://niceeval.dev/reference/define-config#pricing",
          },
        ]),
  ];
}

function cacheReadBlocks(
  report: import("../o11y/cache-read.ts").CacheReadReport | undefined,
): readonly TerminalPanelContentBlock[] {
  if (report === undefined) return [];
  const row = (label: string, summary: import("../o11y/cache-read.ts").CacheReadSummary) => [
    label,
    summary.rate.state === "exact" ? `${(summary.rate.value * 100).toFixed(2)}%` : "Unavailable",
    `${summary.coveredCalls}/${summary.recordedCalls}`,
    summary.collectionComplete ? "Complete" : "Incomplete",
    summary.reasons
      .map((reason) =>
        reason === "adapter-usage-required" ? "Adapter physical call ledger required" : factPhrase(reason),
      )
      .join(", ") || "—",
  ];
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: "Cache read rate" },
    {
      kind: "table",
      columns: [
        { maxWidth: 40, header: "Scope" },
        { maxWidth: 40, header: "Rate" },
        { maxWidth: 40, header: "Covered calls" },
        { maxWidth: 40, header: "Collection" },
        { maxWidth: 40, header: "Reasons" },
      ],
      rows: [
        row("Total", report.total),
        ...report.roles.map((group) => row(`Role: ${group.modelRole ?? "not recorded"}`, group)),
        ...report.models.map((group) =>
          row(
            `${group.modelRole ?? "not recorded"} / ${group.provider ?? "not recorded"} / ${group.model ?? "not recorded"}`,
            group,
          ),
        ),
      ],
      overflow: "wrap",
    },
  ];
}

function modelUsageBlocks(
  value: Pick<UsageView, "configuredModels" | "modelGroups" | "totalCosts"> & {
    readonly judgeUsage: import("../inspection/results.ts").JudgeUsageSummary;
  },
): readonly TerminalPanelContentBlock[] {
  const configured = value.configuredModels;
  const groups = value.modelGroups;
  function recordedCalls(count: number | null): string {
    if (count === null) return "—";
    return count === 0 ? "0 (no recorded calls)" : String(count);
  }
  function configurationBlocks(): readonly TerminalPanelContentBlock[] {
    if (configured.state !== "available")
      return [{ kind: "keyValue", entries: [{ key: "Configuration", value: factPhrase(configured.state) }] }];
    if (configured.bindings.length === 1 && configured.bindings[0].modelRole === "default") {
      const defaultBinding = configured.bindings[0];
      return [
        {
          kind: "keyValue",
          entries: [
            { key: "Configured model (default)", value: defaultBinding.model ?? "—" },
            ...(defaultBinding.reasoningEffort === null
              ? []
              : [{ key: "Effort", value: defaultBinding.reasoningEffort }]),
            { key: "Recorded calls", value: recordedCalls(defaultBinding.recordedCalls) },
          ],
        },
      ];
    }
    if (configured.bindings.length === 0)
      return [{ kind: "keyValue", entries: [{ key: "Configured roles", value: "0" }] }];
    return [
      {
        kind: "table",
        columns: [
          { maxWidth: 40, header: "Role" },
          { maxWidth: 40, header: "Configured model" },
          { maxWidth: 40, header: "Effort" },
          { maxWidth: 40, header: "Recorded calls" },
        ],
        rows: configured.bindings.map((binding) => [
          binding.modelRole,
          binding.model ?? "—",
          binding.reasoningEffort ?? "—",
          recordedCalls(binding.recordedCalls),
        ]),
        overflow: "wrap",
      },
    ];
  }
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: "Configured model roles" },
    ...configurationBlocks(),
    { meta: undefined, attachNext: false, kind: "divider", title: "Actual model usage" },
    {
      kind: "keyValue",
      entries: [
        { key: "State", value: factPhrase(groups.state) },
        { key: "Basis", value: groups.basis },
        {
          key: "Groups",
          value: `${groups.groups.length} shown; ${groups.totalGroupCount ?? "unknown"} total; ${groups.omittedGroupCount} omitted${groups.groupsTruncated ? " (truncated)" : ""}`,
        },
        ...("reason" in groups && groups.reason !== undefined
          ? [{ key: "Reason", value: factPhrase(groups.reason) }]
          : []),
      ],
    },
    {
      kind: "table",
      columns: [
        { header: "Role / provider / actual model", maxWidth: 30 },
        { header: "Calls / tokens", maxWidth: 18 },
        { header: "Application cost", maxWidth: 24 },
      ],
      rows: groups.groups.map((group) => [
        `Role: ${group.modelRole ?? "not recorded"}\nProvider: ${group.provider ?? "not recorded"}\n${group.model ?? "not recorded"}`,
        `${group.recordedCalls} calls\nInput incl. cache: ${metric(projectMetric(group.tokens.inputTotalTokens))}\nOutput: ${metric(projectMetric(group.tokens.outputTokens))}\nTotal: ${metric(projectMetric(group.tokens.totalTokens))}`,
        group.costs.values.length === 0
          ? group.costs.state
          : group.costs.values
              .map(
                (cost) =>
                  `${cost.value} ${cost.currency} (${group.costs.state}${group.costs.state === "partial" ? "; known subtotal" : ""}; ${cost.coveredCalls}/${group.costs.totalCalls} covered; ${cost.source})`,
              )
              .join("; "),
      ]),
      overflow: "wrap",
    },
    ...judgeUsageBlocks("Judge usage", value.judgeUsage),
  ];
}

function judgeUsageBlocks(
  title: string,
  judgeUsage: import("../inspection/results.ts").JudgeUsageSummary,
): readonly TerminalPanelContentBlock[] {
  return [
    { meta: undefined, attachNext: false, kind: "divider", title },
    {
      kind: "keyValue",
      entries:
        "totals" in judgeUsage
          ? [
              {
                key: "Physical calls",
                value:
                  judgeUsage.totals.requests.value === 0 && judgeUsage.totals.requests.state === "available"
                    ? "No Judge calls"
                    : metric(projectMetric(judgeUsage.totals.requests)),
              },
              { key: "Input tokens", value: metric(projectMetric(judgeUsage.totals.inputTotalTokens)) },
              { key: "Output tokens", value: metric(projectMetric(judgeUsage.totals.outputTokens)) },
              { key: "Total tokens", value: metric(projectMetric(judgeUsage.totals.totalTokens)) },
              { key: "Cost", value: factPhrase(judgeUsage.totals.costs.state) },
              ...(judgeUsage.builtinCatalogCalls === undefined
                ? []
                : [{ key: "Built-in catalog estimate", value: `${judgeUsage.builtinCatalogCalls} Judge calls` }]),
              ...judgeUsage.totals.costs.values.map((cost) => ({
                key: cost.currency,
                value: `${cost.value} (${cost.coveredCalls}/${judgeUsage.state === "complete" || judgeUsage.state === "partial" ? judgeUsage.totals.costs.totalCalls : "unknown"} covered; ${cost.source})`,
              })),
              ...(judgeUsage.totals.estimatedRange === undefined
                ? []
                : [estimatedCostRangeEntry(judgeUsage.totals.estimatedRange)]),
            ]
          : [{ key: "State", value: `${judgeUsage.state}; ${factPhrase(judgeUsage.reason)}` }],
    },
  ];
}

function turnCacheReadBlocks(summary: UsageView["turnCacheRead"]): readonly TerminalPanelContentBlock[] {
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: "Cached input share (turn-observed)" },
    {
      kind: "keyValue",
      entries: [
        {
          key: "Share",
          value:
            summary.value === null
              ? factPhrase(summary.state)
              : `${(summary.value * 100).toFixed(2)}% (${summary.state})`,
        },
        {
          key: "Basis",
          value:
            "turn-observed input token buckets. This share measures tokens, with no inference about physical requests or their hit rate.",
        },
        { key: "Covered Turns", value: String(summary.coveredTurns) },
        ...(summary.reason === null ? [] : [{ key: "Reason", value: factPhrase(summary.reason) }]),
        ...summary.missingTurns.map(({ turnId, buckets }) => ({
          key: "Missing buckets",
          value: `${turnId}: ${buckets.join(", ")}`,
        })),
      ],
    },
  ];
}

export function renderUsage(value: UsageView): string {
  return terminal([
    {
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Usage ${value.locator}`,
      meta: factPhrase(value.state),
      blocks: [
        ...totalCostBlocks(value.totalCosts),
        { meta: undefined, attachNext: false, kind: "divider", title: "Application usage" },
        {
          kind: "keyValue",
          entries: [
            { key: "State", value: factPhrase(value.state) },
            ...(value.source === "adapter"
              ? [
                  { key: "Coverage", value: "Recorded calls only" },
                  {
                    key: "Calls",
                    value: boundedPreview(
                      value.calls?.length ?? 0,
                      value.callsTruncated ?? false,
                      value.omittedCallCount ?? 0,
                    ),
                  },
                ]
              : []),
            ...usageTotalEntries(value.totals, value.state),
            {
              key: "Limitations",
              value: boundedPreview(value.limitations.length, value.limitationsTruncated, value.omittedLimitationCount),
            },
            {
              key: "Turns",
              value: boundedPreview(value.turns.length, value.turnsTruncated, value.omittedTurnCount),
            },
            {
              key: "Omitted observations",
              value: value.hasMore ? String(value.omittedObservationCount) : "0",
            },
          ],
        },
        ...cacheReadBlocks(value.cacheRead),
        ...turnCacheReadBlocks(value.turnCacheRead),
        ...modelUsageBlocks(value),
        { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
        {
          kind: "table",
          columns: [{ maxWidth: 40, header: "Limitation" }],
          rows: countedSummaries(value.limitations.map(formatUsageLimitation)).map((limitation) => [limitation]),
          overflow: "wrap",
        },
        {
          meta: undefined,
          attachNext: false,
          kind: "divider",
          title: value.totals.costs === undefined ? "Provider costs" : "Application costs",
        },
        {
          overflow: "truncate",
          kind: "table",
          columns: [
            { maxWidth: 40, header: "Currency" },
            { maxWidth: 40, header: "Value" },
            { maxWidth: 40, header: "State" },
            { maxWidth: 40, header: "Observations" },
          ],
          rows:
            value.totals.costs === undefined
              ? (value.totals.providerCosts?.values ?? []).map((cost) => [
                  cost.currency,
                  cost.value,
                  value.totals.providerCosts!.state,
                  String(cost.observationCount),
                ])
              : value.totals.costs.values.map((cost) => [
                  cost.currency,
                  cost.value,
                  value.totals.costs!.state,
                  `${cost.coveredCalls}/${value.totals.costs!.totalCalls}`,
                ]),
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Turn coverage" },
        {
          overflow: "truncate",
          kind: "table",
          columns: [
            { maxWidth: 40, header: "Turn" },
            { maxWidth: 40, header: "Coverage" },
            { maxWidth: 40, header: "Reason" },
          ],
          rows: value.turns.map((turn) => [
            turn.turnId,
            turn.coverage.state,
            turn.coverage.state === "complete" ? "none" : factPhrase(turn.coverage.reason),
          ]),
        },
        { meta: undefined, attachNext: false, kind: "divider", title: "Observation provenance" },
        {
          kind: "table",
          columns: [
            { maxWidth: 40, header: "Turn" },
            { maxWidth: 40, header: "Observation ID" },
            { maxWidth: 40, header: "Kind" },
            { maxWidth: 40, header: "Provider" },
            { maxWidth: 40, header: "Recorded value" },
          ],
          rows: value.observations.map((observation) => [
            observation.turnId,
            observation.usageObservationId,
            observation.kind,
            observation.provider,
            usageObservationValue(observation),
          ]),
          overflow: "wrap",
        },
      ],
    },
  ]);
}

function usageObservationValue(value: UsageView["observations"][number]): string {
  switch (value.kind) {
    case "token-bucket":
      return `${value.bucket}; ${value.tokens} tokens`;
    case "request":
      return value.requestKind;
    case "provider-cost":
      return `${value.amount} ${value.currency}`;
  }
}

export function renderDiff(value: DiffView): string {
  if ((value.state === "complete" || value.state === "partial") && value.detail !== undefined) {
    const { detail } = value;
    const pageStatus = (page: typeof detail.before | typeof detail.hunks) =>
      page.state === "available" && page.omittedBytes > 0
        ? `available through byte ${page.endOffset} (${page.omittedBytes} bytes remaining)`
        : page.state;
    const hunk = detail.hunks.state === "available" ? detail.hunks.text : "Unified diff unavailable";
    const remaining = detail.hunks.omittedBytes > 0 ? `\nHunks: ${pageStatus(detail.hunks)}` : "";
    return `Diff ${detail.path} (${detail.changeId})\nBefore: ${pageStatus(detail.before)}\nAfter: ${pageStatus(detail.after)}\n${hunk}${remaining}\n`;
  }
  const statusBlocks: TerminalPanelContentBlock[] = [
    {
      kind: "keyValue",
      entries: [
        { key: "State", value: factPhrase(value.state) },
        { key: "Windows", value: String(value.windows.length) },
      ],
    },
  ];
  if (value.state === "invalid") {
    statusBlocks.push(
      { meta: undefined, attachNext: false, kind: "divider", title: "Issues" },
      {
        kind: "table",
        columns: [{ maxWidth: 40, header: "Issue" }],
        rows: value.issues.map((issue) => [issue]),
        overflow: "wrap",
      },
    );
  }
  if (value.state === "complete" || value.state === "partial") {
    if (value.omittedWindowCount > 0) {
      statusBlocks.push({
        kind: "keyValue",
        entries: [
          { key: "Windows remaining", value: String(value.omittedWindowCount) },
          { key: "Changes remaining", value: String(value.omittedChangeCount) },
        ],
      });
    }
    statusBlocks.push(
      { meta: undefined, attachNext: false, kind: "divider", title: "Limitations" },
      {
        kind: "table",
        columns: [{ maxWidth: 40, header: "Limitation" }],
        rows: countedSummaries(value.limitations.map(formatDiffLimitation)).map((limitation) => [limitation]),
        overflow: "wrap",
      },
    );
  }
  const blocks: TerminalBlock[] = [
    {
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Diff ${value.locator}`,
      meta: factPhrase(value.state),
      blocks: statusBlocks,
    },
  ];
  for (const window of value.windows) {
    blocks.push({
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Window ${window.windowId}`,
      meta: `sequence ${window.sequence}`,
      blocks: [
        {
          kind: "keyValue",
          entries: [{ key: "Changes", value: String(window.changes.length) }],
        },
      ],
    });
    for (const change of window.changes) {
      blocks.push({
        footerCommand: undefined,
        capWidth: true,
        kind: "panel",
        title: `Change ${change.changeId}`,
        meta: change.kind,
        blocks: [
          {
            kind: "keyValue",
            entries: [
              { key: "Path", value: change.path },
              { key: "Before", value: fileEndpoint(change.before) },
              { key: "After", value: fileEndpoint(change.after) },
            ],
          },
        ],
      });
    }
  }
  return terminal(blocks);
}

type DiffLimitation = Extract<DiffView, { readonly state: "complete" | "partial" }>["limitations"][number];

function formatDiffLimitation(value: DiffLimitation): string {
  switch (value.code) {
    case "capture-failed":
    case "capture-interrupted":
      return `${factPhrase(value.code)}; stage ${value.stage}; window ${value.atWindowId ?? "not recorded"}`;
    case "collection-cap-reached":
      return `${factPhrase(value.code)}; target ${value.target}; omitted at least ${value.omittedAtLeast}; window ${value.atWindowId ?? "not recorded"}`;
    case "unsupported-input":
      return `${factPhrase(value.code)}; target ${value.target}; omitted at least ${value.omittedAtLeast}`;
  }
}

type DiffEndpoint = Extract<
  DiffView["windows"][number]["changes"][number]["before"],
  { readonly state: "absent" | "present" }
>;

function fileEndpoint(value: DiffEndpoint): string {
  if (value.state === "absent") return "absent";
  const revision = value.revision;
  if (revision.kind === "text") {
    return `text; ${revision.content}; ${revision.byteLength} bytes; ${revision.sha256}`;
  }
  if (revision.kind === "elided") {
    return `elided; ${factPhrase(revision.reason)}; ${revision.byteLength} bytes`;
  }
  return `unavailable; ${factPhrase(revision.reason)}`;
}

export function traceSelector(value: TraceView, id: string) {
  if (value.execution.identityIndex.eventIds.includes(id)) {
    return { kind: "execution-event" as const, eventId: id };
  }
  if (value.execution.identityIndex.evidenceIds.includes(id)) {
    return { kind: "execution-evidence" as const, evidenceId: id };
  }
  if (value.identities.itemIds.includes(id)) {
    return { kind: "item" as const, itemId: id };
  }
  if (value.identities.toolOccurrenceIds.includes(id)) {
    return { kind: "tool-occurrence" as const, toolOccurrenceId: id };
  }
  if (value.identities.commandIds.includes(id)) {
    return { kind: "command" as const, commandId: id };
  }
  return undefined;
}

type Comparison = import("../inspection/index.ts").InspectionSuccessDocumentFor<"runs.compare">["comparison"];
type ComparisonMetric = Comparison["evalDifference"]["metrics"][number];
export type ComparisonAttempt = Pick<AttemptView, "verdict" | "score" | "totalCosts">;
type ComparisonAttempts = ReadonlyMap<string, ComparisonAttempt>;

const COST_DIGITS = 4;
const EXAMPLE_LIMIT = 10;

/** Mean recorded cost per currency, as integers of 10^-places so money never passes through binary floats. */
function meanCosts(attempts: readonly ComparisonAttempt[], places: number): ReadonlyMap<string, bigint> | undefined {
  if (attempts.length === 0 || attempts.some(({ totalCosts }) => totalCosts?.state !== "complete")) return undefined;
  const totals = new Map<string, bigint>();
  for (const { totalCosts } of attempts)
    for (const { currency, value } of totalCosts!.values) {
      const [whole, fraction = ""] = value.split(".");
      totals.set(currency, (totals.get(currency) ?? 0n) + BigInt(`${whole}${fraction.padEnd(places, "0")}`));
    }
  return new Map([...totals].map(([currency, total]) => [currency, total / BigInt(attempts.length)]));
}

function costChange(left: readonly ComparisonAttempt[], right: readonly ComparisonAttempt[]): string {
  const recorded = [...left, ...right].flatMap(({ totalCosts }) => totalCosts?.values ?? []);
  const places = Math.max(0, ...recorded.map(({ value }) => value.split(".")[1]?.length ?? 0)) + COST_DIGITS;
  const baseline = meanCosts(left, places);
  const candidate = meanCosts(right, places);
  if (baseline === undefined || candidate === undefined) return "unavailable";
  const currencies = new Set([...baseline.keys(), ...candidate.keys()]);
  if (currencies.size === 0) return "no charged calls";
  return [...currencies]
    .map((currency) => {
      const a = baseline.get(currency);
      const b = candidate.get(currency);
      if (a === undefined || b === undefined) return `${currency} unavailable`;
      const delta = b - a;
      const digits = (delta < 0n ? -delta : delta).toString().padStart(places + 1, "0");
      const text = `${digits.slice(0, -places)}.${digits.slice(-places)}`.replace(/\.?0+$/u, "");
      if (delta === 0n) return `${currency} 0`;
      return `${currency} ${delta < 0n ? "-" : "+"}${text}`;
    })
    .join("; ");
}

const CONCLUSIONS = {
  better: "candidate is better (the 95% interval is above zero)",
  worse: "candidate is worse (the 95% interval is below zero)",
  inconclusive: "inconclusive (insufficient evidence that either side is better)",
} as const;
const METRIC_TITLES = { "pass-rate": "Pass rate", score: "Score" } as const;
const METRIC_UNITS = { "pass-rate": "percentage points", score: "points" } as const;

const signed = (value: number): string => {
  const text = value.toFixed(1);
  return Number(text) > 0 ? `+${text}` : text.replace(/^-0\.0$/u, "0.0");
};

type GateMetric = NonNullable<Comparison["gate"]>["metrics"][number];

function candidateGapsText(gaps: NonNullable<GateMetric["candidateGaps"]>): string {
  const counts = (["errored", "skipped", "missing", "unscored"] as const)
    .filter((kind) => gaps[kind] > 0)
    .map((kind) => `${gaps[kind]} ${kind}`);
  const count = gaps.evalsWithoutResult;
  const without = count === 0 ? [] : [`the candidate has no usable result for ${count} Eval${count === 1 ? "" : "s"}`];
  const attempts = counts.length === 0 ? [] : [`candidate Attempts: ${counts.join(", ")}`];
  const more = gaps.evalIds.length > 5 ? `, +${gaps.evalIds.length - 5} more` : "";
  return `${[...without, ...attempts].join("; ")} (${gaps.evalIds.slice(0, 5).join(", ")}${more})`;
}

function gateMetricText(value: GateMetric, maxDrop: number): string {
  const result = gateReasonText(value, maxDrop);
  if (value.candidateGaps === null) return result;
  return `${result}${result.endsWith(".") ? "" : "."} Incomplete candidate: ${candidateGapsText(value.candidateGaps)}`;
}

function gateReasonText({ metric, outcome, reason, needed }: GateMetric, maxDrop: number): string {
  const limit = `${fmt(maxDrop)} ${METRIC_UNITS[metric]}`;
  if (outcome === "passed") return `passed: the 95% interval excludes a drop larger than ${limit}`;
  if (outcome === "regressed") return `regressed: the whole 95% interval is a drop larger than ${limit}`;
  if (reason === "candidate-incomplete")
    return "insufficient evidence: the compared results stay within the allowed drop, but the candidate left results out";
  if (reason === "no-paired-evals") return "insufficient evidence: no Eval has usable samples on both sides";
  const options = [
    ...(needed?.samplesPerEval == null ? [] : [`${needed.samplesPerEval} samples per Eval`]),
    ...(needed?.evals == null ? [] : [`${needed.evals} Evals`]),
  ];
  return `insufficient evidence: the 95% interval includes drops both within and beyond ${limit}. ${
    options.length === 0
      ? "The observed difference is too close to the limit for more samples or Evals to settle it; allow a larger drop."
      : `If results stay similar, about ${options.join(" or ")} would settle it.`
  }`;
}

/** Explains a gate that did not pass. */
export function comparisonGateFailure({ gate, evalDifference }: Comparison): string {
  if (gate === null || gate.outcome === "passed") return "";
  const reasons = gate.metrics
    .filter(({ outcome }) => outcome === gate.outcome)
    .map((metric) => `${METRIC_TITLES[metric.metric]} ${gateMetricText(metric, gate.maxDrop)}`);
  const title = gate.outcome === "regressed" ? "Drop gate failed" : "Drop gate undecided";
  return `${title}: ${reasons.length === 0 ? noPairedEval(evalDifference) : reasons.join("\n")}\n`;
}

function noPairedEval({ noPairReason }: Comparison["evalDifference"]): string {
  return noPairReason === "same-executions"
    ? "insufficient evidence: both sides grade the same executions"
    : "insufficient evidence: no Eval has usable samples on both sides";
}

function gateBlocks({ gate, evalDifference }: Comparison): TerminalBlock[] {
  if (gate === null) return [];
  const results = { passed: "passed", regressed: "regressed", inconclusive: "insufficient evidence" } as const;
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: "Drop gate" },
    {
      kind: "keyValue",
      entries: [
        { key: "Result", value: gate.metrics.length === 0 ? noPairedEval(evalDifference) : results[gate.outcome] },
        ...gate.metrics.map((metric) => ({
          key: METRIC_TITLES[metric.metric],
          value: gateMetricText(metric, gate.maxDrop),
        })),
        {
          key: "Coverage",
          value: gate.complete
            ? "complete"
            : "incomplete: some Attempts or Evals were not compared; see Not counted below",
        },
      ],
    },
  ];
}

function metricBlocks(metric: ComparisonMetric): TerminalBlock[] {
  const samples = ({ min, max }: { readonly min: number; readonly max: number }) =>
    min === max ? String(min) : `${min}-${max}`;
  return [
    {
      meta: undefined,
      attachNext: false,
      kind: "divider",
      title: `Difference across Evals · ${METRIC_TITLES[metric.metric].toLowerCase()}`,
    },
    {
      kind: "keyValue",
      entries: [
        { key: "Conclusion", value: CONCLUSIONS[metric.conclusion] },
        {
          key: "Candidate - baseline",
          value: `${signed(metric.difference)} ${METRIC_UNITS[metric.metric]}; 95% interval ${signed(metric.interval.lower)} to ${signed(metric.interval.upper)}`,
        },
        { key: "Evals compared", value: String(metric.evalCount) },
        {
          key: "Samples per Eval",
          value: `${samples(metric.samplesPerEval.left)} baseline; ${samples(metric.samplesPerEval.right)} candidate`,
        },
      ],
    },
  ];
}

function evalDifferenceBlocks(value: Comparison["evalDifference"]): TerminalBlock[] {
  const excluded = (side: "left" | "right") => {
    const { errored, skipped, missing, unscored } = value.excluded[side];
    return `${errored} errored; ${skipped} skipped; ${missing} missing; ${unscored} unscored`;
  };
  return [
    ...(value.metrics.length > 0
      ? value.metrics.flatMap(metricBlocks)
      : [
          { meta: undefined, attachNext: false, kind: "divider" as const, title: "Difference across Evals" },
          { kind: "keyValue" as const, entries: [{ key: "Conclusion", value: noPairedEval(value) }] },
        ]),
    {
      kind: "keyValue",
      entries: [
        { key: "Not counted, baseline", value: excluded("left") },
        { key: "Not counted, candidate", value: excluded("right") },
        ...(value.excluded.sharedAttempts === 0
          ? []
          : [{ key: "Shared Attempts", value: `${value.excluded.sharedAttempts} reused by both sides; not counted` }]),
        ...(value.excluded.evalsWithoutPair === 0
          ? []
          : [{ key: "Evals without a pair", value: String(value.excluded.evalsWithoutPair) }]),
        ...(value.criteriaChangedEvalIds.length === 0
          ? []
          : [{ key: "Criteria changed", value: criteriaChangedText(value.criteriaChangedEvalIds) }]),
      ],
    },
    ...sameExecutionBlocks(value.sameExecution),
  ];
}

function criteriaChangedText(evalIds: readonly string[]): string {
  const more = evalIds.length - EXAMPLE_LIMIT;
  const listed = `${evalIds.slice(0, EXAMPLE_LIMIT).join(", ")}${more > 0 ? `, +${more} more` : ""}`;
  return `${evalIds.length} ${evalIds.length === 1 ? "Eval" : "Evals"} graded with different criteria on the two sides; the difference includes that change: ${listed}`;
}

function sameExecutionBlocks(pairs: Comparison["evalDifference"]["sameExecution"]): TerminalBlock[] {
  if (pairs.length === 0) return [];
  const result = ({ locator, verdict, score }: (typeof pairs)[number]["left"]) =>
    `${verdict ?? "unavailable"}${score.state === "complete" ? ` ${fmt(score.earned)}/${fmt(score.possible)}` : ""} ${locator}`;
  return [
    {
      meta: undefined,
      attachNext: false,
      kind: "divider",
      title: `Same execution, different grading (${pairs.length})`,
    },
    { kind: "raw", text: "Not counted as a difference between the two sides: only the criteria changed." },
    {
      kind: "table",
      columns: ["Eval", "Baseline", "Candidate"].map((header) => ({ maxWidth: 40, header })),
      rows: pairs.map(({ evalId, left, right }) => [evalId, result(left), result(right)]),
      overflow: "wrap",
    },
  ];
}

function comparisonRuns(side: Comparison["left"]): string {
  const runs = side.runs.map((run) => `run:${run.runId}`).join(", ");
  return side.experimentIds.length === 0
    ? runs
    : `${runs} (selected by ${side.experimentIds.map((id) => `exp:${id}`).join(", ")})`;
}

function evalBlocks({ evalDifference, left, right }: Comparison, attempts: ComparisonAttempts): TerminalBlock[] {
  const byEval = (side: Comparison["left"]) => {
    const groups = new Map<string, string[]>();
    for (const { evalId, locator } of side.members) groups.set(evalId, [...(groups.get(evalId) ?? []), locator]);
    return groups;
  };
  const sides = { left: byEval(left), right: byEval(right) };
  const compared = new Set(evalDifference.evals.map(({ evalId }) => evalId));
  const regraded = new Set(evalDifference.sameExecution.map(({ evalId }) => evalId));
  const unpaired = [...new Set([...sides.left.keys(), ...sides.right.keys()])]
    .filter((evalId) => !compared.has(evalId) && !regraded.has(evalId))
    .sort((a, b) => a.localeCompare(b));
  const verdicts = (locators: readonly string[]) => {
    const counts = new Map<string, number>();
    for (const locator of locators) {
      const verdict = attempts.get(locator)!.verdict ?? "unavailable";
      counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
    }
    return counts.size === 0 ? "no Attempt" : [...counts].map(([verdict, count]) => `${count} ${verdict}`).join(", ");
  };
  // Prefer the Attempts that explain a drop: a passed baseline and a failed candidate.
  const example = (locators: readonly string[], preferred: AttemptView["verdict"]) =>
    locators.find((locator) => attempts.get(locator)!.verdict === preferred) ?? locators[0] ?? "none";
  const costs = (evalIds: readonly string[]) => {
    const loaded = (side: ReadonlyMap<string, readonly string[]>) =>
      evalIds.flatMap((evalId) => (side.get(evalId) ?? []).map((locator) => attempts.get(locator)!));
    return costChange(loaded(sides.left), loaded(sides.right));
  };
  const row = (evalId: string, value?: Comparison["evalDifference"]["evals"][number]) => {
    const baseline = sides.left.get(evalId) ?? [];
    const candidate = sides.right.get(evalId) ?? [];
    const cell = (locators: readonly string[], mean: number | undefined) => {
      if (value === undefined || mean === undefined) return verdicts(locators);
      const rate = value.metric === "pass-rate" ? `${fmt(mean)}%` : `${fmt(mean)}/${fmt(value.possible)} points`;
      return `${rate} (${verdicts(locators)})`;
    };
    return [
      evalId,
      cell(baseline, value?.leftMean),
      cell(candidate, value?.rightMean),
      value === undefined ? "not compared" : signed(value.difference),
      costs([evalId]),
    ];
  };
  const changed = evalDifference.evals.filter(({ difference }) => difference !== 0);
  const same = evalDifference.evals.filter(({ difference }) => difference === 0);
  const unchanged = same.map(({ evalId }) => evalId);
  const incomplete = same.filter(({ rightMean, possible }) => rightMean < possible).map(({ evalId }) => evalId);
  const listed = incomplete.slice(0, 5).join(", ");
  changed.sort((a, b) => a.difference / a.possible - b.difference / b.possible || a.evalId.localeCompare(b.evalId));
  const rows = [...changed.map((value) => row(value.evalId, value)), ...unpaired.map((evalId) => row(evalId))];
  const columns = ["Eval", "Baseline", "Candidate", "Change", "Cost change"];
  // An empty cost column would only narrow the Eval IDs.
  const width = rows.some((cells) => cells[4] !== "unavailable") ? 5 : 4;
  const examples = rows.slice(0, EXAMPLE_LIMIT).map(([evalId]) => ({
    key: evalId!,
    value: `${example(sides.left.get(evalId!) ?? [], "passed")}  ${example(sides.right.get(evalId!) ?? [], "failed")}`,
  }));
  return [
    { meta: undefined, attachNext: false, kind: "divider", title: "Changed Evals, largest drop first" },
    ...(rows.length === 0
      ? []
      : [
          {
            kind: "table" as const,
            columns: columns.slice(0, width).map((header) => ({ maxWidth: 40, header })),
            rows: rows.map((cells) => cells.slice(0, width)),
            overflow: "wrap" as const,
          },
        ]),
    {
      kind: "keyValue",
      entries: [
        { key: "Changed", value: String(changed.length) },
        {
          key: "Unchanged",
          value: unchanged.length === 0 ? "0" : `${unchanged.length}; mean cost change ${costs(unchanged)}`,
        },
        ...(incomplete.length === 0
          ? []
          : [
              {
                key: "Unchanged below full",
                value: `${incomplete.length}: ${listed}${incomplete.length > 5 ? `, +${incomplete.length - 5} more` : ""}`,
              },
            ]),
      ],
    },
    ...(examples.length === 0
      ? []
      : [
          {
            meta: undefined,
            attachNext: false,
            kind: "divider" as const,
            title: "Attempts to open: baseline, candidate",
          },
          {
            kind: "keyValue" as const,
            entries: [
              ...examples,
              ...(rows.length > examples.length
                ? [{ key: "More", value: `${rows.length - examples.length} Evals; use --json` }]
                : []),
            ],
          },
        ]),
  ];
}

export function renderComparison(comparison: Comparison, attempts: ComparisonAttempts): string {
  return terminal([
    { meta: undefined, attachNext: false, kind: "divider", title: "Comparison" },
    {
      kind: "keyValue",
      entries: [
        { key: "Baseline", value: comparisonRuns(comparison.left) },
        { key: "Candidate", value: comparisonRuns(comparison.right) },
      ],
    },
    ...gateBlocks(comparison),
    ...evalDifferenceBlocks(comparison.evalDifference),
    ...evalBlocks(comparison, attempts),
  ]);
}

export function renderReferences(project: InspectionProjectResult, attempts: ReferenceAttempts = new Map()): string {
  const previous = project.plannedAttempts.flatMap((slot) =>
    slot.state === "gap" && slot.previous !== null ? [{ ...slot, previous: slot.previous }] : [],
  );
  return terminal([
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: "Historical reference results",
      blocks: [
        ...referenceSummary(project, attempts),
        ...previous.map((slot) => ({
          meta: undefined,
          attachNext: false,
          kind: "divider" as const,
          title: `${slot.experimentId} · ${slot.evalId} · ${attemptNumber(slot)} · ${previousResultText(slot.previous.locator, attempts)}`,
        })),
        ...(project.history.length === 0
          ? []
          : [
              {
                overflow: "truncate" as const,
                kind: "table" as const,
                columns: [
                  { maxWidth: 40, header: "Experiment" },
                  { maxWidth: 40, header: "Eval" },
                  { maxWidth: 40, header: "Attempt" },
                  { maxWidth: 40, header: "Historical result" },
                ],
                rows: project.history.map((slot) => [
                  slot.experimentId,
                  slot.evalId,
                  attemptNumber(slot),
                  slot.locator ?? slot.sourceRunId,
                ]),
              },
            ]),
      ],
    },
  ]);
}

function isAssertionUnmet(assertion: AssertionDetailResult): boolean {
  if ("conclusion" in assertion && assertion.conclusion !== undefined)
    return assertion.conclusion.result !== "passed" && assertion.conclusion.result !== "measured";
  if (!("entry" in assertion)) return true;
  const { decision, contribution } = assertion.entry;
  if (decision.gate === "failed" || decision.result !== "matched") return true;
  if (contribution.state === "unavailable") return true;
  if (contribution.state === "earned" && contribution.earned < contribution.points) return true;
  return false;
}

export function renderAssertions(
  locator: string,
  assertions: readonly AssertionDetailResult[],
  options: {
    readonly full: boolean;
    readonly unmet?: boolean;
    readonly agentJudgeTraces: ReadonlyMap<string, AgentJudgeTrace>;
    readonly summary:
      | { readonly kind: "not-requested" }
      | { readonly kind: "available"; readonly verdict: string; readonly score: ScoredValue };
  } = { full: false, unmet: false, agentJudgeTraces: new Map(), summary: { kind: "not-requested" } },
): string {
  const blocks: TerminalPanelContentBlock[] = [];
  const renderedAgentTraces = new Set<string>();
  const roles = assertions.flatMap((assertion) =>
    "entry" in assertion
      ? [
          {
            gate: assertion.entry.decision.gate,
            result: assertion.entry.decision.result,
            contribution: assertion.entry.contribution,
          },
        ]
      : [],
  );
  if (options.summary.kind === "available") {
    const { verdict, score } = options.summary;
    blocks.push({
      meta: undefined,
      attachNext: false,
      kind: "divider",
      title: assertionVerdictLine(verdict, score),
    });
  }
  if (assertions.some((assertion) => "conclusion" in assertion))
    blocks.push({
      meta: undefined,
      attachNext: false,
      kind: "divider",
      title: "Assertion evidence is not archived",
    });
  const counts = assertionRoleCounts(roles);
  if (counts !== "") blocks.push({ meta: undefined, attachNext: false, kind: "divider", title: counts });

  const visibleAssertions = options.unmet === true ? assertions.filter(isAssertionUnmet) : assertions;
  const omittedMetCount = assertions.length - visibleAssertions.length;

  for (const assertion of visibleAssertions) {
    if (!("entry" in assertion)) {
      blocks.push({
        meta: undefined,
        attachNext: false,
        kind: "divider",
        title:
          assertion.conclusion === undefined
            ? `${assertion.entryId}: ${assertion.state}`
            : `${assertion.conclusion.result}  ${assertion.entryId} · ${assertion.conclusion.label}`,
      });
      if (assertion.conclusion !== undefined) {
        const { gate, points, measurement } = assertion.conclusion;
        const entries = [
          ...(gate ? [{ key: "Gate", value: "yes" }] : []),
          ...(points === undefined ? [] : [{ key: "Points", value: fmt(points) }]),
          ...(measurement === undefined ? [] : [{ key: "Measured", value: fmt(measurement) }]),
        ];
        if (entries.length > 0) blocks.push({ kind: "keyValue", entries });
      }
      continue;
    }
    const entry = assertion.entry;
    blocks.push({
      meta: undefined,
      attachNext: false,
      kind: "divider",
      title: `${assertionRoleLabel({ gate: entry.decision.gate, result: entry.decision.result, contribution: entry.contribution })}  ${entry.entryId} · ${assertion.check.label}`,
    });
    const reasons = assertionReasons(entry.evaluation.observed);
    if (entry.explanationRetention.state === "retained")
      reasons.push(...assertionReasons(entry.explanationRetention.value));
    const failure = options.full ? entry.evaluatorFailure : undefined;
    blocks.push({
      kind: "keyValue",
      entries: [
        ...(entry.decision.reason === null ? [] : [{ key: "Reason", value: factPhrase(entry.decision.reason) }]),
        ...(failure === undefined
          ? []
          : [
              {
                key: "Evaluator failure",
                value:
                  failure.state === "recorded"
                    ? `${failure.name}: ${failure.message}${failure.truncated ? " [truncated]" : ""}`
                    : "not recorded",
              },
            ]),
        ...[...new Set(reasons)].map((value) => ({ key: "Rationale", value })),
        ...commandAssertionFields(entry.evaluation.observed),
      ],
    });
    if (entry.explanationRetention.state === "retained" && entry.explanationRetention.value.kind === "fields") {
      const labels: Readonly<Record<string, string>> = {
        code: "Failure",
        message: "Diagnostic",
        failureDetail: "Failure",
        failureEvidence: "Diagnostic",
      };
      const entries = entry.explanationRetention.value.fields.flatMap((field) =>
        labels[field.label] !== undefined && field.value.kind === "value" && typeof field.value.value === "string"
          ? [{ key: labels[field.label]!, value: field.value.value }]
          : [],
      );
      if (entries.length > 0) blocks.push({ kind: "keyValue", entries });
    }
    if (!("criterion" in entry)) continue;
    const scoreAudit = entry.scoreMatchAudit;
    if (
      scoreAudit?.state === "available" &&
      scoreAudit.audit.kind === "images" &&
      scoreAudit.audit.calls.some(
        (call) => call.state === "admitted" && call.wireBodyVerification === "unavailable-redacted-template",
      )
    ) {
      blocks.push({
        kind: "keyValue",
        entries: [
          {
            key: "Request audit",
            value:
              "The template was redacted. The digest identifies the original bytes sent and cannot be verified from the template.",
          },
        ],
      });
    }
    const agentAudit = entry.agentJudgeAudit;
    if (agentAudit?.state === "available") {
      blocks.push({
        kind: "keyValue",
        entries: [
          { key: "Prompt", value: agentAudit.audit.prompt },
          ...(agentAudit.audit.submission === null
            ? []
            : [
                {
                  key: "Measurement",
                  value: String(
                    "satisfied" in agentAudit.audit.submission.value
                      ? Number(agentAudit.audit.submission.value.satisfied)
                      : agentAudit.audit.submission.value.measurement,
                  ),
                },
                { key: "Rationale", value: agentAudit.audit.submission.value.rationale },
                ...agentAudit.audit.submission.value.evidence.map((item) => ({
                  key: `Evidence (${item.kind})`,
                  value: `${item.ref}: ${item.note}`,
                })),
              ]),
        ],
      });
      const trace = options.agentJudgeTraces.get(agentAudit.audit.trace.id);
      if (options.full && trace !== undefined && !renderedAgentTraces.has(agentAudit.audit.trace.id)) {
        renderedAgentTraces.add(agentAudit.audit.trace.id);
        for (const compact of trace.compactions)
          blocks.push({
            kind: "keyValue",
            entries: [
              {
                key: "Compaction",
                value: `After turn ${compact.trigger}; ${compact.tokensBefore ?? "unknown"} tokens`,
              },
              { key: "Summary", value: compact.summary ?? compact.failure?.message ?? "not recorded" },
            ],
          });
        blocks.push({
          kind: "table",
          columns: [
            { maxWidth: 40, header: "Turn" },
            { maxWidth: 40, header: "Tool" },
            { maxWidth: 40, header: "State" },
            { maxWidth: 40, header: "Arguments" },
            { maxWidth: 40, header: "Result" },
          ],
          rows: trace.tools.map((tool) => [
            String(tool.generation),
            tool.name,
            factPhrase(tool.state),
            recordedTextSummary(tool.arguments),
            tool.result === null ? "not recorded" : recordedTextSummary(tool.result),
          ]),
          overflow: "wrap",
        });
        blocks.push({
          kind: "keyValue",
          entries: [{ key: "Judge session", value: `${trace.session.length} entries` }],
        });
      }
    } else if (agentAudit !== undefined)
      blocks.push({
        kind: "keyValue",
        entries: [
          { key: "Agent Judge audit", value: agentAudit.state },
          ...(agentAudit.state === "invalid" ? [{ key: "Diagnostic", value: agentAudit.message }] : []),
        ],
      });
    if (options.full) {
      if (
        entry.criterion.state === "available" &&
        "kind" in entry.criterion.value &&
        entry.criterion.value.kind === "builtin" &&
        entry.criterion.value.id === "sandbox-change-scope"
      ) {
        blocks.push({
          kind: "keyValue",
          entries: [
            { key: "Criterion", value: entry.criterion.value.id },
            { key: "Allowed paths", value: entry.criterion.value.data.paths.join(", ") },
          ],
        });
      }
      if (
        entry.criterion.state === "available" &&
        "kind" in entry.criterion.value &&
        entry.criterion.value.kind === "builtin" &&
        entry.criterion.value.id === "sandbox-unchanged-within"
      ) {
        blocks.push({
          kind: "keyValue",
          entries: [
            { key: "Criterion", value: entry.criterion.value.id },
            { key: "Protected paths", value: entry.criterion.value.data.paths.join(", ") },
          ],
        });
      }
      if (
        entry.criterion.state === "available" &&
        "kind" in entry.criterion.value &&
        entry.criterion.value.kind === "builtin" &&
        entry.criterion.value.id === "sandbox-workspace-access"
      ) {
        blocks.push({
          kind: "keyValue",
          entries: [
            { key: "Criterion", value: entry.criterion.value.id },
            { key: "Polarity", value: entry.criterion.value.data.polarity },
            { key: "Collection", value: entry.criterion.value.data.collectionMode },
            { key: "Match", value: entry.criterion.value.data.summary },
          ],
        });
      }
      if (
        entry.criterion.state === "available" &&
        "kind" in entry.criterion.value &&
        entry.criterion.value.kind === "builtin" &&
        entry.criterion.value.id === "sandbox-in-diff"
      ) {
        const criterion = entry.criterion.value;
        blocks.push({
          kind: "keyValue",
          entries: [
            { key: "Criterion", value: criterion.id },
            { key: "Pattern", value: `/${criterion.data.pattern}/${criterion.data.flags}` },
            { key: "Content", value: criterion.data.content },
          ],
        });
      }
      if (
        entry.criterion.state === "available" &&
        "kind" in entry.criterion.value &&
        entry.criterion.value.kind === "builtin" &&
        entry.criterion.value.id === "sandbox-diff-paths"
      ) {
        const criterion = entry.criterion.value;
        blocks.push({
          kind: "keyValue",
          entries: [
            { key: "Criterion", value: criterion.id },
            { key: "Operation", value: criterion.data.operation },
            { key: "Pattern", value: `/${criterion.data.pattern}/${criterion.data.flags}` },
            { key: "Content", value: "none" },
          ],
        });
      }
      if (entry.explanationRetention.state === "retained") {
        const value = entry.explanationRetention.value;
        if (value.kind === "fields") {
          const equalityMismatch = value.fields.some(
            ({ label, value }) => label === "code" && value.kind === "value" && value.value === "equals-mismatch",
          );
          const labels: Readonly<Record<string, string>> = {
            expected: "Expected",
            received: equalityMismatch ? "Actual" : "Received",
          };
          blocks.push({
            kind: "keyValue",
            entries: Object.entries(labels).flatMap(([label, key]) => {
              const field = value.fields.find((field) => field.label === label)?.value;
              if (field?.kind === "value" && typeof field.value === "string") return [{ key, value: field.value }];
              return equalityMismatch ? [{ key, value: "comparison preview not recorded" }] : [];
            }),
          });
        }
      }
      if (
        assertion.matcher.state === "available" &&
        assertion.matcher.sourceLedger.sourceSnapshot.scope === "session"
      ) {
        blocks.push({
          kind: "keyValue",
          entries: [{ key: "Session", value: assertion.matcher.sourceLedger.sourceSnapshot.sessionId }],
        });
      }
    }
    const debuggerView = assertion.matcher.debugger;
    if (options.full && debuggerView?.state === "current" && debuggerView.steps.length > 0) {
      blocks.push({
        kind: "table",
        columns: [
          { maxWidth: 40, header: "Step" },
          { maxWidth: 40, header: "State" },
          { maxWidth: 40, header: "Source row" },
        ],
        rows: debuggerView.steps.map((step) => [
          String(step.step),
          factPhrase(step.state),
          step.sourceRow ?? "not recorded",
        ]),
        overflow: "wrap",
      });
    }
  }
  if (assertions.length === 0)
    blocks.push({ meta: undefined, attachNext: false, kind: "divider", title: "No Assertion entries recorded" });
  else if (options.unmet === true) {
    blocks.push({
      meta: undefined,
      attachNext: false,
      kind: "divider",
      title:
        visibleAssertions.length === 0
          ? `All ${assertions.length} assertions met`
          : `Omitted ${omittedMetCount} met assertions (--unmet)`,
    });
  }
  return terminal([
    {
      meta: undefined,
      footerCommand: undefined,
      capWidth: true,
      kind: "panel",
      title: `Assertions ${locator}`,
      blocks,
    },
  ]);
}

function commandAssertionFields(value: AssertionFactValue): { key: string; value: string }[] {
  if (value.kind !== "fields") return [];
  const command = value.fields.find((field) => field.label === "commandResult")?.value;
  if (command?.kind !== "fields") return [];
  return command.fields.flatMap((field) =>
    field.value.kind === "value" ? [{ key: field.label, value: String(field.value.value) }] : [],
  );
}

function assertionReasons(value: AssertionFactValue): string[] {
  if (value.kind !== "fields") return [];
  const state = value.fields.find((field) => field.label === "state")?.value;
  if (state?.kind === "value" && state.value === "unavailable") return [];
  return value.fields.flatMap((field) => {
    if (field.label === "rationale" || field.label === "reason") {
      if (field.value.kind === "value" && typeof field.value.value === "string")
        return [field.label === "reason" ? factPhrase(field.value.value) : recordedTextSummary(field.value.value)];
      if (field.label === "rationale" && field.value.kind === "fields") {
        const state = field.value.fields.find((item) => item.label === "state")?.value;
        const text = field.value.fields.find((item) => item.label === "value")?.value;
        if (
          state?.kind === "value" &&
          state.value === "available" &&
          text?.kind === "value" &&
          typeof text.value === "string"
        )
          return [text.value];
      }
    }
    return assertionReasons(field.value);
  });
}

export function renderAssertionPage(assertion: typeof PagedAssertionDetailSchema.Type): string {
  return terminal([
    { kind: "divider", meta: undefined, attachNext: false, title: `Assertion ${assertion.entryId}` },
    {
      kind: "keyValue",
      entries: assertion.fields.map((field) => {
        const preview = new TextDecoder()
          .decode(decodeBase64Bytes(field.base64.slice(0, 160)), { stream: true })
          .replaceAll("\uFFFD", "");
        return {
          key: field.path,
          value: `Bytes ${field.offset}–${field.nextOffset ?? field.byteLength} of ${field.byteLength}  ${preview}`,
        };
      }),
    },
  ]);
}

export function renderAssertionMatrix(matrix: import("../inspection/assertion-matrix.ts").AssertionMatrix): string {
  const blocks: TerminalBlock[] = [];
  for (const value of matrix.evals) {
    blocks.push({ meta: undefined, attachNext: false, kind: "divider", title: value.evalId });
    blocks.push({ kind: "raw", text: "* marks different decisions or scores across columns." });
    value.columns.forEach((column, index) =>
      blocks.push({
        kind: "raw",
        text: `${index + 1}: ${column.experimentId} #${attemptNumber(column)} ${column.locator ?? (column.publication.state === "absent" ? column.publication.reason : "pending")}`,
      }),
    );
    blocks.push({
      overflow: "truncate",
      kind: "table",
      columns: [
        { maxWidth: 40, header: "Criterion" },
        ...value.columns.map((_, index) => ({ maxWidth: 40, header: String(index + 1) })),
      ],
      rows: [
        [
          "Verdict / score",
          ...value.columns.map((column) => `${column.verdict ?? "—"} / ${metric(projectMetric(column.score))}`),
        ],
        ...value.rows.map((row) => [
          `${row.distinct ? "* " : ""}${[...row.groupPath, row.label].join(" / ")}`,
          ...row.cells.map(function matrixCell(cell) {
            if (cell.state === "absent") return "—";
            if (cell.state !== "available") return cell.state;
            return cell.entries
              .map(function entryScore({ result, contribution }) {
                if (contribution.state === "earned") return `${fmt(contribution.earned)}/${fmt(contribution.points)}`;
                if (contribution.state === "unavailable") return `${result} (—/${fmt(contribution.points)})`;
                return result;
              })
              .join("; ");
          }),
        ]),
      ],
    });
    if (value.unlabeled.some((count) => count > 0))
      blocks.push({ kind: "raw", text: `Unlabeled entries by column: ${value.unlabeled.join(", ")}` });
  }
  blocks.push({
    kind: "raw",
    text: `Matrix ${matrix.state}; omitted: ${matrix.omitted.evals} evals, ${matrix.omitted.rows} rows, ${matrix.omitted.columns} columns.`,
  });
  return terminal(blocks);
}
