import type { ReactElement } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import type { Cell, MetricValue, TableContent } from "../components/cell.tsx";
import { canonicalAttemptHref, TableContentView } from "../components/TableContentView.tsx";
import type { Locale } from "../shell/types.ts";
import { AttemptDialog } from "../attempt/AttemptDialog.tsx";
import { Kpi } from "../attempt/details/summary.tsx";
import { Grid } from "../components/primitives/index.tsx";
import { formatInstant } from "../components/primitives/shared.ts";
import type { RunMemberModel, RunPageModel } from "./model.ts";
import { useCurrentGeneration } from "../data/index.ts";
import { runQueryOptions } from "./load.ts";
import { localizedMessage } from "../components/locale.ts";
import { experimentDisplayLabel } from "../../../../../experiment/presentation.ts";

const runPhaseMessages = {
  "run.before": "run.phase.before",
  "run.discovery": "run.phase.discovery",
  "run.plan": "run.phase.plan",
  "run.dispatch": "run.phase.dispatch",
  "run.after": "run.phase.after",
} as const;

const VERDICTS = ["passed", "failed", "scored", "errored", "skipped"] as const;

/** Attempts without a verdict are counted by why they have none. */
function resultText(members: readonly RunMemberModel[], t: TFunction): string {
  const verdicts = VERDICTS.map((verdict) => ({
    text: t(`verdict.${verdict}`),
    count: members.filter((member) => member.verdict === verdict).length,
  }));
  const unresolved = members.filter((member) => member.verdict === undefined);
  const states = [...new Set(unresolved.map(({ state }) => state))].map((state) => ({
    text: t(`run.source.${state}`),
    count: unresolved.filter((member) => member.state === state).length,
  }));
  return [...verdicts, ...states]
    .filter(({ count }) => count > 0)
    .map(({ text, count }) => `${count} ${text}`)
    .join("; ");
}

function verdictCell({ verdict, locator, score }: RunMemberModel): Cell {
  if (locator === undefined) return { kind: "notApplicable" };
  const link: Cell = { kind: "locator", locator, verdict: undefined };
  if (verdict === undefined) return link;
  const result: Cell = {
    kind: "verdict",
    mode: "single",
    verdict,
    label: verdict === "scored" ? localizedMessage("verdict.scored") : undefined,
    bare: false,
  };
  return { kind: "stack", cells: verdict === "scored" ? [result, metricCell(score), link] : [result, link] };
}

/** Every value here belongs to one Attempt, whose link is already in the verdict column. */
function metricCell(metric: MetricValue): Cell {
  return metric.value === undefined
    ? { kind: "notApplicable" }
    : { kind: "metric", metric: { ...metric, refs: [] }, showCoverage: false };
}

function sourceCell({ state, sourceRunId }: RunMemberModel, t: TFunction): Cell {
  const text = t(`run.source.${state}`);
  if (sourceRunId === undefined) return { kind: "text", text, detail: undefined };
  return {
    kind: "link",
    text: `${text} ${sourceRunId.slice(0, 8)}`,
    href: `#/run/${encodeURIComponent(sourceRunId)}`,
    title: sourceRunId,
  };
}

export function RunPage({ model, locale }: { readonly model: RunPageModel; readonly locale: Locale }): ReactElement {
  const { t } = useTranslation();
  const experimentTitle = experimentDisplayLabel(model);
  const { members, adapter } = model;
  const reused = members.filter(({ state }) => state === "carried" || state === "accepted").length;
  const table: TableContent = {
    columns: [
      { key: "eval", header: t("current.eval") },
      { key: "attempt", header: t("current.attempt") },
      { key: "verdict", header: t("run.verdict") },
      { key: "source", header: t("run.source") },
      { key: "duration", header: t("attempt.duration") },
      { key: "cost", header: t("run.cost") },
    ].map((column) => ({ ...column, better: undefined })),
    rows: members.map((member) => ({
      key: member.plannedAttemptId,
      cells: {
        eval: { kind: "text", text: member.evalId, detail: undefined },
        attempt: { kind: "text", text: String(member.attemptNumber), detail: undefined },
        verdict: verdictCell(member),
        source: sourceCell(member, t),
        duration: metricCell(member.durationMs),
        cost: metricCell(member.costUSD),
      },
      subRows: [],
      variant: "normal",
    })),
  };
  return (
    <section className="niceeval-report niceeval-section">
      <h2 className="niceeval-section-title">
        {t("run.title")} · {experimentTitle}
      </h2>
      <Grid className="niceeval-attempt-summary-kpis">
        <Kpi label={t("run.results")} value={resultText(members, t)} />
        {reused === 0 ? null : <Kpi label={t("run.reused")} value={`${reused}/${members.length}`} />}
        <Kpi label={t("run.state")} value={t(`run.state.${model.state}`)} />
        <Kpi label={t("attempt.started")} value={formatInstant(new Date(model.startedAt).toISOString(), locale)} />
        {adapter === undefined ? null : <Kpi label={t("attempt.adapter")} value={adapter.name} />}
        <Kpi label="Run ID" value={model.runId} />
      </Grid>
      {model.diagnostics.length === 0 ? null : (
        <section aria-label={t("run.errors")}>
          <h3>{t("run.errors")}</h3>
          {model.diagnostics.map((diagnostic) => {
            const affected = new Set(diagnostic.affectedPlannedAttemptIds);
            const evals = [
              ...new Set(
                model.members.filter((member) => affected.has(member.plannedAttemptId)).map((member) => member.evalId),
              ),
            ];
            return (
              <article key={diagnostic.diagnosticId}>
                <p>{t(runPhaseMessages[diagnostic.phase])}</p>
                <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{diagnostic.summary}</pre>
                {affected.size === 0 ? null : <p>{t("run.affectedAttempts", { count: affected.size })}</p>}
                <ul>
                  {evals.map((evalId) => (
                    <li key={evalId}>{evalId}</li>
                  ))}
                </ul>
              </article>
            );
          })}
        </section>
      )}
      <TableContentView
        data={table}
        searchable
        locale={locale}
        hrefForLocator={canonicalAttemptHref}
        sort={undefined}
        className="niceeval-run-table"
      />
      <details>
        <summary>{t("attempt.recordingDetails")}</summary>
        {adapter === undefined ? null : (
          <p>
            {adapter.name} · {adapter.contract} · {adapter.behaviorRevision ?? t("attempt.adapterRevisionNotDeclared")}
          </p>
        )}
        <ul>
          {members.map(({ plannedAttemptId, evalId, attemptNumber }) => (
            <li key={plannedAttemptId}>
              {evalId} · {attemptNumber} · <code>{plannedAttemptId}</code>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

export function RunRoute(
  props: {
    readonly runId: string;
  } & ({ readonly presentation: "page" } | { readonly presentation: "dialog"; readonly onClose: () => void }),
): ReactElement {
  const generation = useCurrentGeneration();
  const { data: model } = useSuspenseQuery(runQueryOptions(generation, props.runId));
  const { i18n } = useTranslation();
  const locale: Locale = i18n.resolvedLanguage === "zh-CN" ? "zh-CN" : "en";
  const page = <RunPage model={model} locale={locale} />;
  if (props.presentation === "page") return page;
  return (
    <AttemptDialog title={locale === "zh-CN" ? "运行" : "Run"} onClose={props.onClose}>
      {page}
    </AttemptDialog>
  );
}
