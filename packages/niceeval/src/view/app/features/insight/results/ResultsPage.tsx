import { useLocation } from "react-router-dom";
import { Result } from "effect";
import { decodeInspectionOperation } from "@niceeval/inspection/public.ts";
import { useState, type ReactElement } from "react";
import { projectOperation } from "../data/operations.ts";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ExperimentResults } from "./experiment-table/index.tsx";
import type { Locale } from "../shell/types.ts";
import { overviewData, type ResultsPageModel } from "./model.ts";
import { useInspectionQuery, useCurrentGeneration } from "../data/index.ts";
import { experimentQueryOptions, resultsQueryOptions } from "./load.ts";
import type { InsightRuntimeSnapshot } from "../shell/App.tsx";
import type { InsightTarget } from "../shell/types.ts";
import { Grid } from "../components/primitives/index.tsx";
import { CurrentResults } from "./CurrentResults.tsx";
import { CostGaps } from "../components/primitives/cost-gaps.tsx";
import { experimentDisplayLabel } from "../../../../../experiment/presentation.ts";
import type { ViewCatalogSelection } from "../shell/manifest.ts";

export function ResultsPage({
  model,
  locale,
  unavailableReason,
}: {
  readonly model: ResultsPageModel;
  readonly locale: Locale;
  readonly unavailableReason: string | undefined;
}): ReactElement {
  const { t } = useTranslation();
  if (model.targetMode === "current") {
    return (
      <CurrentResultsPage
        key={JSON.stringify([model.current.targetIdentity, model.selectedExperiments])}
        model={model}
        locale={locale}
      />
    );
  }
  if (model.targetMode === "unavailable") {
    const historicalRun = model.overview.catalog.runExperiments[0]?.runId;
    return (
      <section className="niceeval-report niceeval-section" role="alert">
        <h1>{t("current.unavailable")}</h1>
        <p>{t("current.unavailableDetail")}</p>
        {unavailableReason === undefined || unavailableReason === null ? null : (
          <p>
            {t("current.unavailableReason")}: {unavailableReason}
          </p>
        )}
        {historicalRun === undefined ? null : (
          <a href={`#/run/${encodeURIComponent(historicalRun)}`}>{t("current.historicalRun")}</a>
        )}
      </section>
    );
  }
  const experiments = overviewData(model.overview, model.selectedExperiments);
  const historicalRuns = model.overview.catalog.runExperiments.filter(({ experimentId }) =>
    experiments.some((experiment) => experiment.experimentId === experimentId),
  );
  return (
    <>
      <header className="niceeval-report niceeval-hero">
        <h1 className="niceeval-hero-title">{t("insight.title")}</h1>
        <p>{t("current.historicalResults")}</p>
        <RunLinks runs={historicalRuns} />
      </header>
      <div className="niceeval-view-report-slot">
        {model.costSummary.state === "not-requested" ? null : <ExperimentCosts summary={model.costSummary.value} />}
        {experiments.length <= 1 ? null : (
          <nav aria-label={t("nav.experiments")}>
            <ul>
              {experiments.map((experiment) => (
                <li key={experiment.experimentId}>
                  <a href={experiment.href}>{experimentDisplayLabel(experiment)}</a>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <ExperimentResults
          data={{
            selectionTitle: model.selectionTitle,
            experiments,
          }}
          locale={locale}
        />
      </div>
    </>
  );
}

function CurrentResultsPage({
  model,
  locale,
}: {
  readonly model: Extract<ResultsPageModel, { readonly targetMode: "current" }>;
  readonly locale: Locale;
}) {
  const { t } = useTranslation();
  const [showHistory, setShowHistory] = useState(false);
  const references = useInspectionQuery<"project.get">(
    showHistory
      ? {
          ...projectOperation(model.selectedExperiments.length ? model.selectedExperiments : undefined),
          includeHistory: true,
        }
      : undefined,
  );
  const historical = showHistory ? references.data : undefined;
  return (
    <>
      <CurrentResults
        project={historical?.project ?? model.current}
        otherFailures={model.overview.failingExperiments.filter(
          ({ experimentId }) =>
            model.selectedExperiments.length > 0 && !model.selectedExperiments.includes(experimentId),
        )}
        locale={locale}
      >
        <label>
          <input
            type="checkbox"
            checked={showHistory}
            onChange={(event) => setShowHistory(event.currentTarget.checked)}
          />{" "}
          {t("current.showHistory")}
        </label>
        {showHistory && references.isPending ? <p role="status">{t("report.loadingDetails")}</p> : null}
        {showHistory && references.isError ? <p role="alert">{t("report.unableToLoadDetails")}</p> : null}
      </CurrentResults>
      <RunLinks runs={historical?.selection.selectedRuns ?? []} />
    </>
  );
}

function RunLinks({ runs }: { readonly runs: ViewCatalogSelection["runExperiments"] }): ReactElement | null {
  const { t } = useTranslation();
  if (runs.length === 0) return null;
  return (
    <ul className="niceeval-report">
      {runs.map((run) => (
        <li key={run.runId}>
          <a href={`#/run/${encodeURIComponent(run.runId)}`}>{t("current.historicalRun")}</a>
          {" · "}
          {experimentDisplayLabel(run)}
          {" · "}
          <code>{run.runId}</code>
        </li>
      ))}
    </ul>
  );
}

function ExperimentCosts({
  summary,
}: {
  readonly summary: Extract<
    Extract<ResultsPageModel, { readonly targetMode: "history" }>["costSummary"],
    { readonly state: "available" }
  >["value"];
}): ReactElement {
  const { t } = useTranslation();
  const { totalCosts, coverage } = summary;
  const complete = totalCosts.state === "complete";
  const title = t(complete ? "experimentCost.totalCosts" : "experimentCost.knownSubtotal");
  function costSourceText(source: "reported" | "estimated" | "mixed"): string {
    switch (source) {
      case "reported":
        return t("cell.costReported");
      case "estimated":
        return t("cell.costEstimated");
      default:
        return t("cell.costMixed");
    }
  }
  const counts = [
    ["experimentCost.selectedSlots", coverage.plannedAttemptCount],
    ["experimentCost.resolvedSlots", coverage.recordedAttemptCount],
    ["experimentCost.originAttempts", coverage.originAttemptCount],
    ["experimentCost.completeAttempts", coverage.completeAttemptCount],
    ["experimentCost.partialAttempts", coverage.partialAttemptCount],
    ["experimentCost.unavailableAttempts", coverage.unavailableAttemptCount],
    ["experimentCost.unresolvedSlots", coverage.missingAttemptCount],
  ] as const;
  return (
    <section className="niceeval-report niceeval-section" aria-label={title}>
      <h2 className="niceeval-section-title">{title}</h2>
      <p>{t("experimentCost.scope")}</p>
      <p>{t(complete ? "usage.costComplete" : "usage.costIncomplete")}</p>
      <CostGaps costs={totalCosts} />
      {totalCosts.values.length === 0 ? (
        <p>{t(complete ? "usage.noRecordedCharges" : "cell.metricUnavailable")}</p>
      ) : (
        totalCosts.values.map((cost) => (
          <p key={cost.currency}>
            {cost.value} {cost.currency} · {costSourceText(cost.source)}
          </p>
        ))
      )}
      <Grid className="">
        {counts.map(([label, count]) => (
          <div className="niceeval-kpi" key={label}>
            <span className="niceeval-kpi-label">{t(label)}</span>
            <span className="niceeval-kpi-value">{count}</span>
          </div>
        ))}
      </Grid>
    </section>
  );
}

export function ResultsRoute({
  target,
}: {
  readonly target: Extract<InsightTarget, { readonly kind: "group" | "experiment" }>;
}): ReactElement {
  const selection = new URLSearchParams(useLocation().search);
  const ids = selection.getAll("experiment");
  function assertionExperimentIds(): readonly string[] {
    if (ids.length > 0) return ids;
    if (target.kind === "experiment") return [target.experimentId];
    return [];
  }
  if (selection.get("aspect") === "assertions") return <AssertionMatrix experimentIds={assertionExperimentIds()} />;
  return target.kind === "group" ? (
    <GroupResultsRoute groupKind={target.groupKind} groupKey={target.key} />
  ) : (
    <ExperimentResultsRoute experimentId={target.experimentId} />
  );
}

function GroupResultsRoute({
  groupKind,
  groupKey,
}: {
  readonly groupKind: string | undefined;
  readonly groupKey: string | undefined;
}) {
  const generation = useCurrentGeneration();
  const snapshot = generation.snapshot as InsightRuntimeSnapshot;
  const { data: model } = useSuspenseQuery(
    resultsQueryOptions(generation, snapshot.manifest, snapshot.overview, snapshot.targetMode, groupKind, groupKey),
  );
  return <LocalizedResultsPage model={model} />;
}

function ExperimentResultsRoute({ experimentId }: { readonly experimentId: string }) {
  const generation = useCurrentGeneration();
  const snapshot = generation.snapshot as InsightRuntimeSnapshot;
  const { data: model } = useSuspenseQuery(
    experimentQueryOptions(generation, snapshot.overview, snapshot.targetMode, experimentId),
  );
  return <LocalizedResultsPage model={model} />;
}

function LocalizedResultsPage({ model }: { readonly model: ResultsPageModel }) {
  const { i18n } = useTranslation();
  const generation = useCurrentGeneration();
  const snapshot = generation.snapshot as InsightRuntimeSnapshot;
  const locale = (i18n.resolvedLanguage ?? "en") as Locale;
  return (
    <ResultsPage
      model={model}
      locale={locale}
      unavailableReason={snapshot.targetMode === "unavailable" ? snapshot.targetFailureReason : undefined}
    />
  );
}

function AssertionMatrix({ experimentIds }: { readonly experimentIds: readonly string[] }): ReactElement {
  const { t } = useTranslation();
  const decoded = decodeInspectionOperation({ kind: "experiments.assertions", experimentIds });
  const query = useInspectionQuery<"experiments.assertions">(
    Result.isSuccess(decoded) && decoded.success.kind === "experiments.assertions" ? decoded.success : undefined,
  );
  if (query.isError || Result.isFailure(decoded)) return <p role="alert">{t("report.unableToLoadDetails")}</p>;
  if (query.isPending) return <p role="status">{t("report.loadingDetails")}</p>;
  return (
    <div className="niceeval-report">
      {query.data.matrix.evals.map((evaluation) => (
        <section key={evaluation.evalId}>
          <h2>{evaluation.evalId}</h2>
          <table>
            <thead>
              <tr>
                <th>{t("attempt.assertions")}</th>
                {evaluation.columns.map((column, index) => (
                  <th key={index}>
                    {column.experimentId} · {column.attemptOrdinal + 1}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {evaluation.rows.map((row, index) => (
                <tr key={index}>
                  <th>{[...row.groupPath, row.label].join(" / ")}</th>
                  {row.cells.map((cell, index) => (
                    <td key={index}>
                      {cell.state === "available"
                        ? cell.entries.map((entry) => (
                            <a
                              key={entry.entryId}
                              href={`#/attempt/${encodeURIComponent(evaluation.columns[index]!.locator!.replace(/^@/, ""))}?aspect=assertions&id=${entry.entryId}`}
                            >
                              {entry.result}{" "}
                            </a>
                          ))
                        : cell.state}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </div>
  );
}
