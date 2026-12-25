import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useInspectionQuery } from "../../data/index.ts";
import { attemptOperation } from "../../data/operations.ts";
import {
  formatDurationMs,
  formatInstant,
  formatPoints,
  type ReportLocale,
} from "../../components/primitives/shared.ts";
import type { Attempt, Timing } from "../model/documents.ts";
import { timingSpan } from "../model/trace.ts";

export function Kpi({ label, value }: { readonly label: string; readonly value: string }): ReactElement {
  return (
    <div className="niceeval-kpi">
      <span className="niceeval-kpi-label">{label}</span>
      <span className="niceeval-kpi-value">{value}</span>
    </div>
  );
}

/** People count from 1; the stored ordinal starts at 0. */
export function attemptNumber(attempt: Attempt): number | undefined {
  const slot = attempt.originRun.plannedAttempts.find(
    ({ plannedAttemptId }) => plannedAttemptId === attempt.core.plannedAttemptId,
  );
  return slot === undefined ? undefined : slot.attemptOrdinal + 1;
}

/** Recorded activities may be incomplete; the span is then only a lower bound. */
export function attemptDuration(timing: Timing): { readonly ms: number; readonly partial: boolean } | undefined {
  if (timing.activities.length === 0) return undefined;
  return { ms: timingSpan(timing), partial: timing.state !== "complete" || timing.hasMore };
}

export function AttemptSummary({
  attempt,
  locale,
}: {
  readonly attempt: Attempt;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  const timing = useInspectionQuery(attemptOperation("attempt.timing", attempt.locator));
  const verdict = attempt.verdict ?? "unknown";
  const score = attempt.score.state === "complete" ? attempt.score.earned : undefined;
  const scored = verdict === "passed" && score !== undefined;
  const run = attempt.originRun;
  const durationText = () => {
    if (timing.data === undefined) return timing.isError ? t("cell.metricUnavailable") : "…";
    const duration = attemptDuration(timing.data.timing);
    if (duration === undefined) return t("cell.metricUnavailable");
    return `${formatDurationMs(duration.ms)}${duration.partial ? ` (${t("current.partial")})` : ""}`;
  };
  return (
    <div className="niceeval-attempt-summary">
      <div className="niceeval-attempt-summary-head">
        <span className={`niceeval-verdict-pill niceeval-verdict-${verdict}`}>
          {scored ? t("attempt.scoreCompleted") : t(`attempt.verdict.${verdict}`)}
        </span>
        <span className="niceeval-attempt-summary-locator">{attempt.locator}</span>
      </div>
      <div className="niceeval-grid niceeval-attempt-summary-kpis">
        <Kpi label={t("attempt.experiment")} value={run.experimentId} />
        <Kpi label={t("attempt.eval")} value={attempt.core.evalId} />
        <Kpi label={t("attempt.title")} value={String(attemptNumber(attempt) ?? "—")} />
        {score === undefined ? null : <Kpi label={t("attempt.score")} value={formatPoints(score, locale)} />}
        <Kpi label={t("attempt.started")} value={formatInstant(new Date(run.startedAt).toISOString(), locale)} />
        <Kpi label={t("attempt.duration")} value={durationText()} />
      </div>
    </div>
  );
}

/** Recording facts a reader needs only when the evidence itself is in question. */
export function RecordingDetails({ attempt }: { readonly attempt: Attempt }): ReactElement {
  const { t } = useTranslation();
  const adapter = attempt.originRun.context.execution.adapter;
  const states = Object.entries(attempt.sections);
  return (
    <details>
      <summary>{t("attempt.recordingDetails")}</summary>
      <dl className="niceeval-assertion-facts">
        {adapter === null ? null : (
          <div>
            <dt>{t("attempt.adapter")}</dt>
            <dd>
              {adapter.name} · {adapter.contract} ·{" "}
              {adapter.behaviorRevision ?? t("attempt.adapterRevisionNotDeclared")}
            </dd>
          </div>
        )}
        <div>
          <dt>Run</dt>
          <dd>
            <a href={`#/run/${encodeURIComponent(attempt.originRun.runId)}`}>{attempt.originRun.runId}</a>
          </dd>
        </div>
        {(["partial", "unavailable", "not-archived", "not-recorded"] as const).map((state) => {
          const names = states.filter(([, section]) => section.state === state).map(([name]) => name);
          return names.length === 0 ? null : (
            <div key={state}>
              <dt>{t(`attempt.sectionState.${state}`)}</dt>
              <dd>{names.join(", ")}</dd>
            </div>
          );
        })}
      </dl>
    </details>
  );
}
