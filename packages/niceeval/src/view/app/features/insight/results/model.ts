import type { InspectionSuccessDocumentFor } from "../../../../../inspection/public.ts";
import { sharedExperimentDisplayNames } from "../../../../../experiment/presentation.ts";
import {
  type AttemptListItem,
  type ExperimentListEvalRow,
  type ExperimentListItem,
  type ExperimentMetrics,
  type MetricValue,
  type Verdict,
} from "../results/experiment-table/index.tsx";
import type { ViewCatalogSelection } from "../shell/manifest.ts";
import { closeAdapterIdentity } from "../data/adapter-identity.ts";

interface OverviewCell {
  readonly experimentId: string;
  readonly evalId: string;
  readonly evaluationKind: "pass" | "points" | "mixed";
  readonly passRate: MetricValue<number>;
  readonly score: MetricValue<number>;
  readonly costUSD: MetricValue<number>;
  readonly durationMs: MetricValue<number>;
  readonly tokens: MetricValue<number>;
  readonly members: readonly OverviewMember[];
}

interface OverviewMember {
  readonly runId: string;
  readonly attemptOrdinal: number;
  readonly publication:
    | { readonly state: "pending" }
    | { readonly state: "absent"; readonly reason: string }
    | {
        readonly state: "published";
        readonly locator: string;
        readonly verdict: Verdict | undefined;
        readonly score: MetricValue<number>;
        readonly costUSD: MetricValue<number>;
        readonly durationMs: MetricValue<number>;
        readonly tokens: MetricValue<number>;
      };
}

interface OverviewAggregate {
  readonly evaluationKind: "pass" | "points" | "mixed";
  readonly passRate: MetricValue<number>;
  readonly score: MetricValue<number>;
  readonly costUSD: MetricValue<number>;
  readonly durationMs: MetricValue<number>;
  readonly tokens: MetricValue<number>;
}

interface OverviewGroup extends OverviewAggregate {
  readonly groupPath: readonly string[];
}

interface OverviewExperiment extends OverviewAggregate {
  readonly plugins: NonNullable<ExperimentListItem["plugins"]>;
  readonly experimentId: string;
  readonly adapter: AdapterValue;
  readonly model: ExecutionValue;
  readonly groups: readonly OverviewGroup[];
}

type ExecutionValue =
  | { readonly state: "available"; readonly value: string }
  | { readonly state: "mixed" }
  | { readonly state: "unavailable" };

type AdapterValue = ExperimentListItem["adapter"];

export interface ClosedOverview {
  readonly cells: readonly OverviewCell[];
  readonly experiments: readonly OverviewExperiment[];
  readonly catalog: ViewCatalogSelection;
  /** Experiments of the current project whose latest usable Attempts failed or errored, in contract order. */
  readonly failingExperiments: readonly { readonly experimentId: string; readonly failing: number }[];
}

interface ResultsPageBase {
  readonly overview: ClosedOverview;
  readonly selectedExperiments: readonly string[];
  readonly selectionTitle: string;
}

export type ResultsPageModel = ResultsPageBase &
  (
    | {
        readonly targetMode: "current";
        readonly current: InspectionSuccessDocumentFor<"project.get">["project"];
      }
    | {
        readonly targetMode: "history";
        readonly costSummary:
          | { readonly state: "not-requested" }
          | {
              readonly state: "available";
              readonly value: InspectionSuccessDocumentFor<"experiment.get">["experiment"]["costSummary"];
            };
      }
    | { readonly targetMode: "unavailable" }
  );

type CurrentProject = InspectionSuccessDocumentFor<"project.get">["project"];

type CurrentSlot = CurrentProject["plannedAttempts"][number];

export interface CurrentResultRow {
  readonly slot: CurrentSlot;
  readonly verdict: Verdict | null;
  /** Present only for a scored Attempt that counts toward the current results. */
  readonly score: CurrentProject["cells"][number]["score"] | undefined;
  /** The Attempt that explains this row; null when the position has none under the current identity. */
  readonly locator: string | null;
}

function isFailing({ verdict }: CurrentResultRow): boolean {
  return verdict === "failed" || verdict === "errored";
}

function blockerOf(slot: CurrentSlot) {
  return slot.state === "gap" ? slot.blocker : undefined;
}

/** One cause usually blocks many positions, so each distinct cause is listed once. */
export function currentBlockers(project: CurrentProject) {
  const blockers = project.plannedAttempts.flatMap((slot) => blockerOf(slot) ?? []);
  return [...new Map(blockers.map((blocker) => [JSON.stringify(blocker), blocker])).values()];
}

/**
 * Groups already closed project.get slots for presentation; no recorded member is reselected.
 * Failures come first, and the contract order is otherwise preserved.
 */
export function currentExperimentRows(project: CurrentProject) {
  const members = new Map(
    project.cells.flatMap((cell) =>
      cell.members.flatMap((member) =>
        member.publication.state === "published" ? [[member.publication.attemptLocator, member] as const] : [],
      ),
    ),
  );
  function closeRow(slot: CurrentSlot): CurrentResultRow {
    if (slot.state === "gap")
      return {
        slot,
        verdict: slot.latestAttempt?.verdict ?? null,
        score: undefined,
        locator: slot.latestAttempt?.locator ?? null,
      };
    const member = members.get(slot.locator);
    return {
      slot,
      verdict: member?.verdict ?? null,
      score: member?.verdict === "scored" ? member.score : undefined,
      locator: slot.locator,
    };
  }
  return project.experiments
    .map((experiment) => {
      const rows = project.plannedAttempts
        .filter((slot) => slot.experimentId === experiment.experimentId)
        .map(closeRow)
        .sort((left, right) => Number(isFailing(right)) - Number(isFailing(left)));
      const covered = rows.filter(({ slot }) => slot.state === "reuse").length;
      const unknown = rows.filter(({ slot }) => blockerOf(slot) !== undefined).length;
      return {
        experiment,
        rows,
        covered,
        gaps: rows.length - covered - unknown,
        unknown,
        failing: rows.filter(isFailing).length,
      };
    })
    .sort((left, right) => Number(right.failing > 0) - Number(left.failing > 0));
}

export function currentFailingExperiments(project: CurrentProject): ClosedOverview["failingExperiments"] {
  return currentExperimentRows(project).flatMap(({ experiment: { experimentId }, failing }) =>
    failing === 0 ? [] : [{ experimentId, failing }],
  );
}

export function closeOverview(
  document: Pick<InspectionSuccessDocumentFor<"overview.get">, "selection" | "overview">,
): ClosedOverview {
  const cells = document.overview.cells.map((cell) => ({
    experimentId: cell.experimentId,
    evalId: cell.evalId,
    evaluationKind: cell.evaluationKind,
    passRate: projectMetric(cell.verdict.passRate),
    score: projectMetric(cell.score),
    costUSD: projectMetric(cell.costUSD),
    durationMs: projectMetric(cell.durationMs),
    tokens: projectMetric(cell.tokens),
    members: cell.members.map((member) => ({
      runId: member.runId,
      attemptOrdinal: member.attemptOrdinal,
      publication:
        member.publication.state === "published"
          ? {
              state: "published" as const,
              locator: member.publication.attemptLocator,
              verdict: member.verdict ?? undefined,
              score: projectMetric(member.score),
              costUSD: projectMetric(member.costUSD),
              durationMs: projectMetric(member.durationMs),
              tokens: projectMetric(member.tokens),
            }
          : member.publication,
    })),
  }));
  const experiments = document.overview.experiments.map((experiment) => ({
    experimentId: experiment.experimentId,
    evaluationKind: experiment.evaluationKind,
    passRate: projectMetric(experiment.verdict.passRate),
    score: projectMetric(experiment.score),
    costUSD: projectMetric(experiment.costUSD),
    durationMs: projectMetric(experiment.durationMs),
    tokens: projectMetric(experiment.tokens),
    adapter: projectAdapter(experiment.adapter),
    plugins: experiment.plugins,
    model: experiment.model,
    groups: experiment.groups.map((group) => ({
      groupPath: group.groupPath,
      evaluationKind: group.evaluationKind,
      passRate: projectMetric(group.verdict.passRate),
      score: projectMetric(group.score),
      costUSD: projectMetric(group.costUSD),
      durationMs: projectMetric(group.durationMs),
      tokens: projectMetric(group.tokens),
    })),
  }));
  const experimentIds = experiments.map(({ experimentId }) => experimentId);
  const runExperiments =
    document.selection.selectedRuns ??
    uniqueBy(
      cells.flatMap((cell) =>
        cell.members.map((member) => ({
          runId: member.runId,
          experimentId: cell.experimentId,
          displayName: cell.experimentId,
        })),
      ),
      ({ runId }) => runId,
    );
  const attemptExperiments = uniqueBy(
    cells.flatMap((cell) =>
      cell.members.flatMap((member) =>
        member.publication.state !== "published"
          ? []
          : [{ locator: member.publication.locator, experimentId: cell.experimentId }],
      ),
    ),
    ({ locator }) => locator,
  );
  return {
    failingExperiments: [],
    cells,
    experiments,
    catalog: {
      experiments: experimentIds,
      runExperiments,
      attemptExperiments,
    },
  };
}

type OverviewMetric = InspectionSuccessDocumentFor<"overview.get">["overview"]["cells"][number]["score"];

function projectAdapter(
  value: InspectionSuccessDocumentFor<"overview.get">["overview"]["experiments"][number]["adapter"],
): AdapterValue {
  if (value.state === "mixed") return value;
  const identity = closeAdapterIdentity(value.value);
  return identity === undefined ? { state: "none" } : { state: "available", value: identity };
}

function projectMetric(metric: OverviewMetric): MetricValue<number> {
  return {
    value: metric.value ?? undefined,
    state: metric.state,
    samples: metric.samples,
    total: metric.total,
    basis: metric.basis === "planned-attempt" ? "slot" : metric.basis,
    issues: metric.issues,
    refs: metric.refs.map((ref) => ({
      identity: { kind: ref.identity.kind, locator: ref.identity.locator },
    })),
    unit: metric.unit,
    source:
      "source" in metric && (metric.source === "reported" || metric.source === "estimated" || metric.source === "mixed")
        ? metric.source
        : undefined,
  };
}

export function overviewData(
  overview: ClosedOverview,
  selectedExperiments: readonly string[],
): readonly ExperimentListItem[] {
  const selected = new Set(selectedExperiments);
  const displayNames = sharedExperimentDisplayNames(overview.catalog.runExperiments);
  const cells = overview.cells.filter(({ experimentId }) => selected.has(experimentId));
  const allEvalIds = [...new Set(cells.map(({ evalId }) => evalId))];
  return selectedExperiments.flatMap((experimentId) => {
    const experiment = overview.experiments.find((candidate) => candidate.experimentId === experimentId);
    if (experiment === undefined) return [];
    const experimentCells = cells.filter((cell) => cell.experimentId === experimentId);
    if (experimentCells.length === 0) return [];
    const evalRows = experimentCells.map(closeEvalRow);
    const evaluationKind = experiment.evaluationKind;
    const missingEvalIds = allEvalIds.filter((evalId) => !experimentCells.some((cell) => cell.evalId === evalId));
    return [
      {
        experimentId,
        displayName: displayNames.get(experimentId) ?? experimentId,
        adapter: experiment.adapter,
        plugins: experiment.plugins,
        model: experiment.model,
        flags: undefined,
        evaluationKind,
        score: experiment.score,
        costUSD: experiment.costUSD,
        durationMs: experiment.durationMs,
        tokens: experiment.tokens,
        endToEndPassRate: experiment.passRate,
        missingEvalIds,
        groupMetrics: groupMetrics(experiment.groups),
        evalRows,
        href: `#/experiment/${encodeURIComponent(experimentId)}`,
      } satisfies ExperimentListItem,
    ];
  });
}

function closeEvalRow(cell: OverviewCell): ExperimentListEvalRow {
  const attempts = cell.members.flatMap((member): readonly AttemptListItem[] => {
    if (member.publication.state !== "published") return [];
    return [
      {
        locator: member.publication.locator,
        experimentId: cell.experimentId,
        evalId: cell.evalId,
        attemptOrdinal: member.attemptOrdinal,
        verdict: member.publication.verdict,
        failureSummary: undefined,
        evaluationKind: cell.evaluationKind === "pass" ? "pass" : "points",
        score: member.publication.score,
        costUSD: member.publication.costUSD,
        durationMs: member.publication.durationMs,
        tokens: member.publication.tokens,
        startedAt: undefined,
        href: `#/attempt/${member.publication.locator.startsWith("@") ? member.publication.locator.slice(1) : member.publication.locator}`,
        passRate: undefined,
      },
    ];
  });
  return {
    evalId: cell.evalId,
    evaluationKind: cell.evaluationKind === "pass" ? "pass" : "points",
    score: cell.score,
    costUSD: cell.costUSD,
    durationMs: cell.durationMs,
    tokens: cell.tokens,
    endToEndPassRate: cell.passRate,
    attempts,
  };
}

function groupMetrics(groups: readonly OverviewGroup[]): ReadonlyMap<string, ExperimentMetrics> {
  return new Map(
    groups.map(
      (group) =>
        [
          group.groupPath.join("/"),
          {
            passRate: group.passRate,
            score: group.score,
            costUSD: group.costUSD,
            durationMs: group.durationMs,
            tokens: group.tokens,
          },
        ] as const,
    ),
  );
}

function uniqueBy<Value>(values: readonly Value[], keyOf: (value: Value) => string): readonly Value[] {
  const output = new Map<string, Value>();
  for (const value of values) output.set(keyOf(value), value);
  return [...output.values()];
}
