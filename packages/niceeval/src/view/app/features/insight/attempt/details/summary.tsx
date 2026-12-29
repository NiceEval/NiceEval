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
import { attemptHref } from "../../../../../attempt-route.ts";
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
  if (timing.totalDurationMs === null) return undefined;
  if (timing.totalDurationMs !== undefined) return { ms: timing.totalDurationMs, partial: timing.state === "partial" };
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
        {attempt.grading.cause === "executed" ? null : (
          <span className="niceeval-verdict-pill">{t("attempt.regraded")}</span>
        )}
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

/** Says which parts are missing because the result came from an archive, and not because nothing was recorded. */
export function ArchivedParts({ attempt }: { readonly attempt: Attempt }): ReactElement | null {
  const { t } = useTranslation();
  if (attempt.source !== "archive") return null;
  const missing = Object.entries(attempt.sections).filter(([, { state }]) => state === "not-archived");
  return (
    <p role="note">
      {t("attempt.archived", {
        parts: missing
          .map(([name]) => t(`attempt.archivedPart.${name as keyof Attempt["sections"]}`))
          .join(t("attempt.archivedPart.separator")),
      })}
    </p>
  );
}

const GRADING_LIST_LIMIT = 10;

/** What a later grading changed, and the other gradings of the same execution. */
export function Gradings({
  attempt,
  locale,
}: {
  readonly attempt: Attempt;
  readonly locale: ReportLocale;
}): ReactElement | null {
  const { t } = useTranslation();
  const { grading, gradingChange: change, otherGradings } = attempt;
  if (grading.cause === "executed" && otherGradings.length === 0) return null;
  type Outcome = Pick<Attempt, "verdict" | "score">;
  const outcome = ({ verdict, score }: Outcome) =>
    [
      t(`attempt.verdict.${verdict ?? "unknown"}`),
      ...(score.state === "complete" ? [formatPoints(score.earned, locale)] : []),
    ].join(" · ");
  const madeBy = ({ cause, runId }: Pick<Attempt["grading"], "cause" | "runId">) =>
    cause === "executed" ? (
      t("attempt.gradingCause.executed")
    ) : (
      <>
        {t(`attempt.gradingCause.${cause}`)} ·{" "}
        <a href={`#/run/${encodeURIComponent(runId)}`}>Run {runId.slice(0, 8)}</a>
      </>
    );
  type Changed = NonNullable<typeof change>["assertions"][number];
  const result = (value: Changed["from"]) =>
    value === null
      ? "—"
      : `${t(`attempt.gradedResult.${value.result}`)}${value.earned === null ? "" : ` (${formatPoints(value.earned, locale)})`}`;
  const more = (total: number) =>
    total > GRADING_LIST_LIMIT ? <p>{t("attempt.gradingsShown", { shown: GRADING_LIST_LIMIT, total })}</p> : null;
  return (
    <section aria-label={t("attempt.gradings")}>
      <h3>{t("attempt.gradings")}</h3>
      <dl className="niceeval-assertion-facts niceeval-grading-facts">
        <div>
          <dt>{t("attempt.gradingSource")}</dt>
          <dd>{madeBy(grading)}</dd>
        </div>
        {grading.cause === "executed" ? null : (
          <div>
            <dt>{t("attempt.gradingBefore")}</dt>
            <dd>
              {change === null ? (
                t("attempt.gradingDeleted")
              ) : (
                <>
                  {outcome({ verdict: change.verdict.from, score: change.score.from })} ·{" "}
                  <a href={attemptHref(change.base)}>{change.base}</a>
                </>
              )}
            </dd>
          </div>
        )}
        {change === null ? null : (
          <>
            <div>
              <dt>{t("attempt.gradingAfter")}</dt>
              <dd>{outcome(attempt)}</dd>
            </div>
            <div>
              <dt>{t("attempt.changedAssertions", { count: change.assertions.length })}</dt>
              <dd>
                {change.assertions.length === 0 ? t("attempt.noChangedAssertions") : null}
                <ul>
                  {change.assertions.slice(0, GRADING_LIST_LIMIT).map((item) => (
                    <li key={(item.to ?? item.from)!.entryId}>
                      {[...item.groupPath, item.title].join(" / ")} ·{" "}
                      {item.change === "changed"
                        ? `${result(item.from)} → ${result(item.to)}`
                        : `${t(`attempt.assertionChange.${item.change}`)} · ${result(item.to ?? item.from)}`}
                    </li>
                  ))}
                </ul>
                {more(change.assertions.length)}
              </dd>
            </div>
          </>
        )}
        {otherGradings.length === 0 ? null : (
          <div>
            <dt>{t("attempt.otherGradings", { count: otherGradings.length })}</dt>
            <dd>
              <ul>
                {otherGradings.slice(0, GRADING_LIST_LIMIT).map((other) => (
                  <li key={other.locator}>
                    <a href={attemptHref(other.locator)}>{other.locator}</a> · {outcome(other)} · {madeBy(other)}
                  </li>
                ))}
              </ul>
              {more(otherGradings.length)}
            </dd>
          </div>
        )}
      </dl>
    </section>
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
