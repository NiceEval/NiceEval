import { useLocation, useNavigate } from "react-router-dom";
import { Result } from "effect";
import { useState, type ReactElement, type ReactNode } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";

import { decodeInspectionOperation } from "@niceeval/inspection/public.ts";
import { experimentDisplayLabel } from "../../../../../experiment/presentation.ts";
import { Loaded } from "../components/section.tsx";
import { useCurrentGeneration, useInspectionQuery } from "../data/index.ts";
import { overviewOperation } from "../data/operations.ts";
import type { InsightRuntimeSnapshot } from "../shell/App.tsx";
import { resultsScope, scopeSearch, type ResultsScope } from "../shell/manifest.ts";
import type { InsightSurface, InsightTarget, Locale } from "../shell/types.ts";
import { CurrentResults } from "./CurrentResults.tsx";
import { ExperimentCosts } from "./ExperimentCosts.tsx";
import { ExperimentResults } from "./experiment-table/index.tsx";
import { resultsQueryOptions } from "./load.ts";
import { closeOverview, overviewData, type ClosedOverview, type ResultsPageModel } from "./model.ts";
import { attemptHref } from "../../../../attempt-route.ts";

type ResultsTarget = Extract<InsightTarget, { readonly kind: "group" | "experiment" }>;

export function ResultsRoute({
  target,
  location,
}: {
  readonly target: ResultsTarget;
  readonly location: InsightSurface["location"];
}): ReactElement {
  const selection = new URLSearchParams(location.search);
  if (selection.get("aspect") !== "assertions") return <ResultsPage target={target} location={location} />;
  const requested = selection.getAll("experiment");
  const fallback = target.kind === "experiment" ? [target.experimentId] : [];
  return <AssertionMatrix experimentIds={requested.length > 0 ? requested : fallback} />;
}

/** One page for every scope: what needs attention, then the comparison with its Attempt hierarchy, then costs. */
function ResultsPage({
  target,
  location,
}: {
  readonly target: ResultsTarget;
  readonly location: InsightSurface["location"];
}): ReactElement {
  const { i18n, t } = useTranslation();
  const locale: Locale = i18n.resolvedLanguage === "zh-CN" ? "zh-CN" : "en";
  const generation = useCurrentGeneration();
  const snapshot = generation.snapshot as InsightRuntimeSnapshot;
  const { data: model } = useSuspenseQuery(
    resultsQueryOptions(generation, snapshot.manifest, snapshot.overview, snapshot.targetMode, target),
  );
  const scope = model.targetMode === "history" ? "recorded" : resultsScope(location.search);
  return (
    <>
      <header className="niceeval-report niceeval-page-header">
        <h1>{t("insight.title")}</h1>
        {model.targetMode === "history" ? (
          <p>{t("current.historicalResults")}</p>
        ) : (
          <ScopeSwitch scope={scope} pathname={location.pathname} />
        )}
      </header>
      {snapshot.targetMode === "unavailable" ? (
        <TargetUnavailable
          reason={snapshot.targetFailureReason}
          historicalRun={snapshot.overview.catalog.runExperiments[0]?.runId}
        />
      ) : null}
      {scope === "recorded" ? (
        <RecordedResults model={model} overview={snapshot.overview} locale={locale} />
      ) : model.targetMode === "current" ? (
        <CurrentResults
          project={model.project}
          otherFailures={snapshot.overview.failingExperiments.filter(
            ({ experimentId }) =>
              model.selectedExperiments.length > 0 && !model.selectedExperiments.includes(experimentId),
          )}
          locale={locale}
        >
          <Comparison
            overview={model.current}
            experimentIds={model.selectedExperiments}
            scope={scope}
            locale={locale}
          />
        </CurrentResults>
      ) : null}
    </>
  );
}

function ScopeSwitch({ scope, pathname }: { readonly scope: ResultsScope; readonly pathname: string }): ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { key } = useLocation();
  // The address changes only after the route loads; until then the radio shows the reader's choice, not the old scope.
  const [choice, setChoice] = useState({ key, scope });
  const shown = choice.key === key ? choice.scope : scope;
  if (choice.key !== key) setChoice({ key, scope });
  const options = [
    ["current", t("current.title")],
    ["recorded", t("current.historicalResults")],
  ] as const;
  return (
    <fieldset className="niceeval-scope-switch">
      <legend className="niceeval-view-sr-only">{t("results.scope")}</legend>
      {options.map(([value, label]) => (
        <label key={value}>
          <input
            type="radio"
            name="results-scope"
            checked={shown === value}
            onChange={() => {
              setChoice({ key, scope: value });
              navigate(`${pathname}${scopeSearch(value)}`, { state: null });
            }}
          />
          {label}
        </label>
      ))}
    </fieldset>
  );
}

function TargetUnavailable({
  reason,
  historicalRun,
}: {
  readonly reason: string | undefined;
  readonly historicalRun: string | undefined;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <section className="niceeval-report niceeval-section" role="alert">
      <h2 className="niceeval-section-title">{t("current.unavailable")}</h2>
      <p>{t("current.unavailableDetail")}</p>
      {reason === undefined ? null : (
        <p>
          {t("current.unavailableReason")}: {reason}
        </p>
      )}
      {historicalRun === undefined ? null : (
        <a href={`#/run/${encodeURIComponent(historicalRun)}`}>{t("current.historicalRun")}</a>
      )}
    </section>
  );
}

/** The latest recorded Run of each Experiment, whether or not it still matches the project. */
function RecordedResults({
  model,
  overview,
  locale,
}: {
  readonly model: ResultsPageModel;
  readonly overview: ClosedOverview;
  readonly locale: Locale;
}): ReactElement {
  const { t } = useTranslation();
  // Without a current project the prepared overview already holds the recorded results.
  const recorded = useInspectionQuery<"overview.get">(model.targetMode === "current" ? overviewOperation() : undefined);
  const page = (results: ClosedOverview): ReactNode => {
    const experimentIds =
      model.selectedExperiments.length > 0
        ? model.selectedExperiments
        : results.experiments.map(({ experimentId }) => experimentId);
    return (
      <>
        <Comparison overview={results} experimentIds={experimentIds} scope="recorded" locale={locale}>
          {model.targetMode === "history" && experimentIds.length === 1 ? (
            <ExperimentCosts experimentId={experimentIds[0]!} />
          ) : null}
        </Comparison>
        <RunLinks
          title={t("results.runs")}
          runs={results.catalog.runExperiments.filter(({ experimentId }) => experimentIds.includes(experimentId))}
        />
        {model.targetMode === "current" ? (
          <RunLinks
            title={t("results.removedExperiments")}
            runs={results.catalog.runExperiments.filter(
              ({ experimentId }) => !overview.catalog.experiments.includes(experimentId),
            )}
          />
        ) : null}
      </>
    );
  };
  return model.targetMode === "current" ? (
    <Loaded query={recorded}>{(document) => page(closeOverview(document))}</Loaded>
  ) : (
    <>{page(overview)}</>
  );
}

function Comparison({
  overview,
  experimentIds,
  scope,
  locale,
  children,
}: {
  readonly overview: ClosedOverview;
  readonly experimentIds: readonly string[];
  readonly scope: ResultsScope;
  readonly locale: Locale;
  readonly children?: ReactNode;
}): ReactElement {
  const { t } = useTranslation();
  const experiments = overviewData(
    overview,
    experimentIds.length > 0 ? experimentIds : overview.experiments.map(({ experimentId }) => experimentId),
    scopeSearch(scope),
  );
  return (
    <div className="niceeval-view-report-slot">
      {experiments.length === 0 ? (
        <p>{t("results.none")}</p>
      ) : (
        <ExperimentResults experiments={experiments} locale={locale} />
      )}
      {children}
    </div>
  );
}

function RunLinks({
  title,
  runs,
}: {
  readonly title: string;
  readonly runs: ClosedOverview["catalog"]["runExperiments"];
}): ReactElement | null {
  const { t } = useTranslation();
  if (runs.length === 0) return null;
  return (
    <section className="niceeval-report niceeval-section" aria-label={title}>
      <h2 className="niceeval-section-title">{title}</h2>
      <ul>
        {runs.map((run) => (
          <li key={run.runId}>
            <a href={`#/run/${encodeURIComponent(run.runId)}`}>{t("current.historicalRun")}</a>
            {" · "}
            {experimentDisplayLabel(run)} · <code>{run.runId}</code>
          </li>
        ))}
      </ul>
    </section>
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
                              href={attemptHref(evaluation.columns[index]!.locator!, {
                                aspect: "assertions",
                                id: entry.entryId,
                              })}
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
