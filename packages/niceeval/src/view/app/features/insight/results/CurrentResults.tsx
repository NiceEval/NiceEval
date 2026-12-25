import { Fragment, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { InspectionSuccessDocumentFor } from "../../../../../inspection/public.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Grid } from "../components/primitives/index.tsx";
import { formatMetricScalar, metricStateText } from "../components/format.ts";
import type { Locale } from "../shell/types.ts";
import { currentBlockers, currentExperimentRows, type ClosedOverview, type CurrentResultRow } from "./model.ts";

type Project = InspectionSuccessDocumentFor<"project.get">["project"];
type ProjectSlot = Project["plannedAttempts"][number];
type Metric = Project["totals"]["verdict"]["passRate"];

function metricText(value: Metric, locale: Locale, partial: string, unit: string | undefined = value.unit): string {
  const number =
    value.value === null
      ? metricStateText(value.state, locale)
      : formatMetricScalar(value.value, unit, undefined, locale);
  return value.state === "partial" ? `${number} (${partial})` : number;
}

function attemptHref(locator: string): string {
  return `#/attempt/${encodeURIComponent(locator.startsWith("@") ? locator.slice(1) : locator)}`;
}

function isSourceReviewedSlot(slot: ProjectSlot): boolean {
  return (
    slot.state === "reuse" && slot.explanation?.kind === "match" && slot.explanation.via.includes("source-review/v1")
  );
}

type IdentityChange = Extract<
  NonNullable<Extract<ProjectSlot, { state: "gap" }>["explanation"]>,
  { kind: "changed" }
>["deltas"][number];

const VISIBLE_CHANGES = 3;
const INLINE_VALUE_LENGTH = 40;

function changeText(change: IdentityChange, t: TFunction): string {
  const { selector, kind, from, to } = change;
  // Long values are summaries of whole files or settings; the changed input already names them.
  if (
    kind === "changed" &&
    from !== undefined &&
    to !== undefined &&
    from.length <= INLINE_VALUE_LENGTH &&
    to.length <= INLINE_VALUE_LENGTH
  )
    return t("current.change.values", { selector, from, to });
  return t(`current.change.${kind}`, { selector });
}

function gapText(slot: Extract<ProjectSlot, { state: "gap" }>, t: TFunction): string {
  function changes(): string {
    if (slot.explanation?.kind !== "changed") return t("current.change.unexplained");
    const { deltas } = slot.explanation;
    const visible = deltas.slice(0, VISIBLE_CHANGES).map((change) => changeText(change, t));
    if (deltas.length > VISIBLE_CHANGES)
      visible.push(t("current.change.more", { total: deltas.length - VISIBLE_CHANGES }));
    return visible.join(", ");
  }
  return t(`current.reason.${slot.reason}`, { changes: changes() });
}

function ResultCell({ row, locale }: { readonly row: CurrentResultRow; readonly locale: Locale }): ReactElement {
  const { t } = useTranslation();
  const { slot, verdict, score, locator } = row;
  function outcomeText(): string {
    if (score !== undefined) {
      const earned = metricText(score, locale, t("current.partial"));
      return `${t("attempt.score")} ${earned}`;
    }
    return t(`attempt.verdict.${verdict ?? "unknown"}`);
  }
  return (
    <>
      {locator === null ? null : (
        <>
          <span className={`niceeval-verdict-pill niceeval-verdict-${verdict ?? "unreadable"}`}>{outcomeText()}</span>{" "}
          <a href={attemptHref(locator)}>{locator}</a>
        </>
      )}
      {slot.state === "reuse" ? (
        isSourceReviewedSlot(slot) ? (
          <>
            {" "}
            · <span>{t("current.sourceReviewedBadge")}</span>
          </>
        ) : null
      ) : (
        <>
          {locator === null ? null : " · "}
          <span>{gapText(slot, t)}</span>
          {slot.previous === null || slot.previous.locator === locator ? null : (
            <>
              {" "}
              · <a href={attemptHref(slot.previous.locator)}>{t("current.previousResult")}</a>
            </>
          )}
        </>
      )}
    </>
  );
}

export function CurrentResults({
  project,
  otherFailures,
  children,
  locale,
}: {
  readonly project: Project;
  /** Failures outside the selected Experiments, which this page would otherwise hide. */
  readonly otherFailures: ClosedOverview["failingExperiments"];
  readonly children: ReactNode;
  readonly locale: Locale;
}): ReactElement {
  const { t } = useTranslation();
  const history = project.history;
  const verdicts = project.totals.verdict.tally;
  const experiments = currentExperimentRows(project);
  const blockers = currentBlockers(project);
  const unknown = experiments.reduce((total, group) => total + group.unknown, 0);
  const sourceReviewed = project.plannedAttempts.filter(isSourceReviewedSlot).length;
  const quality = project.totals.evaluationKind === "pass" ? project.totals.verdict.passRate : project.totals.score;
  return (
    <>
      <header className="niceeval-report niceeval-hero">
        <h1 className="niceeval-hero-title">{t("insight.title")}</h1>
        <p>{t("current.title")}</p>
        {children}
      </header>
      <section className="niceeval-report niceeval-section" aria-label={t("current.summary")}>
        <h2 className="niceeval-section-title">{t("current.summary")}</h2>
        <Grid className="">
          <div className="niceeval-kpi">
            <span className="niceeval-kpi-label">{t("current.covered")}</span>
            <span className="niceeval-kpi-value">
              {project.coverage.covered}/{project.coverage.expected}
            </span>
          </div>
          {sourceReviewed > 0 ? (
            <div className="niceeval-kpi">
              <span className="niceeval-kpi-label">{t("current.sourceReviewed")}</span>
              <span className="niceeval-kpi-value">{sourceReviewed}</span>
            </div>
          ) : null}
          <div className="niceeval-kpi">
            <span className="niceeval-kpi-label">{t("current.gaps")}</span>
            <span className="niceeval-kpi-value">{project.coverage.gaps - unknown}</span>
          </div>
          {unknown > 0 ? (
            <div className="niceeval-kpi">
              <span className="niceeval-kpi-label">{t("current.unknown")}</span>
              <span className="niceeval-kpi-value">{unknown}</span>
            </div>
          ) : null}
          <div className="niceeval-kpi">
            <span className="niceeval-kpi-label">{t("current.failing")}</span>
            <span className="niceeval-kpi-value">{experiments.reduce((total, { failing }) => total + failing, 0)}</span>
          </div>
          <div className="niceeval-kpi">
            <span className="niceeval-kpi-label">{t("current.verdicts")}</span>
            <span className="niceeval-kpi-value">
              {project.totals.evaluationKind === "points" ? (
                <>
                  {verdicts.scored} {t("verdict.scored")}; {verdicts.errored} {t("verdict.errored")}; {verdicts.skipped}{" "}
                  {t("verdict.skipped")}
                </>
              ) : (
                <>
                  {verdicts.passed} {t("verdict.passed")}; {verdicts.failed} {t("verdict.failed")};
                  {verdicts.scored > 0 ? (
                    <>
                      {" "}
                      {verdicts.scored} {t("verdict.scored")};
                    </>
                  ) : null}{" "}
                  {verdicts.errored} {t("verdict.errored")}; {verdicts.skipped} {t("verdict.skipped")}
                </>
              )}
            </span>
          </div>
          <div className="niceeval-kpi">
            <span className="niceeval-kpi-label">
              {t(project.totals.evaluationKind === "pass" ? "experimentList.passRate" : "experimentList.totalScore")}
            </span>
            <span className="niceeval-kpi-value">
              {metricText(
                quality,
                locale,
                t("current.partial"),
                project.totals.evaluationKind === "pass" ? "%" : quality.unit,
              )}
            </span>
          </div>
        </Grid>
        {blockers.length === 0 ? null : (
          <section aria-label={t("current.blockers")}>
            <h3>{t("current.blockers")}</h3>
            <ul>
              {blockers.map((blocker) => (
                <li key={JSON.stringify(blocker)}>
                  {blocker.summary}
                  {blocker.actions.map((action) => (
                    <div key={action}>{action}</div>
                  ))}
                </li>
              ))}
            </ul>
          </section>
        )}
        {otherFailures.length === 0 ? null : (
          <p>
            {t("current.otherFailures")}{" "}
            {otherFailures.map(({ experimentId, failing }, index) => (
              <Fragment key={experimentId}>
                {index === 0 ? null : " · "}
                <a href={`#/experiment/${encodeURIComponent(experimentId)}`}>
                  {experimentId} ({failing})
                </a>
              </Fragment>
            ))}
          </p>
        )}
      </section>
      <section className="niceeval-report niceeval-section" aria-label={t("nav.experiments")}>
        <h2 className="niceeval-section-title">{t("nav.experiments")}</h2>
        <div className="niceeval-table-wrap" style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>{t("experimentList.experiment")}</th>
                <th>{t("current.covered")}</th>
                <th>{t("current.gaps")}</th>
                <th>{t("current.failing")}</th>
                <th>
                  {t(
                    project.totals.evaluationKind === "pass" ? "experimentList.passRate" : "experimentList.totalScore",
                  )}
                </th>
              </tr>
            </thead>
            <tbody>
              {experiments.map(({ experiment, rows, covered, gaps, failing }) => {
                const value = experiment.evaluationKind === "pass" ? experiment.verdict.passRate : experiment.score;
                return (
                  <tr key={experiment.experimentId}>
                    <th scope="row">
                      <a href={`#/experiment/${encodeURIComponent(experiment.experimentId)}`}>
                        {experiment.experimentId}
                      </a>
                    </th>
                    <td>
                      {covered}/{rows.length}
                    </td>
                    <td>{gaps}</td>
                    <td>{failing}</td>
                    <td>
                      {metricText(
                        value,
                        locale,
                        t("current.partial"),
                        experiment.evaluationKind === "pass" ? "%" : value.unit,
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {experiments.map(({ experiment, rows, covered, gaps, unknown, failing }) => (
          <section key={experiment.experimentId} aria-label={experiment.experimentId}>
            <details open={failing > 0}>
              <summary>
                <strong>{experiment.experimentId}</strong> · {t("current.covered")} {covered}/{rows.length} ·{" "}
                {t("current.gaps")} {gaps}
                {unknown > 0 ? (
                  <>
                    {" "}
                    · {t("current.unknown")} {unknown}
                  </>
                ) : null}
                {failing > 0 ? (
                  <span className="niceeval-verdict-failed">
                    {" "}
                    · {t("current.failing")} {failing}
                  </span>
                ) : null}
              </summary>
              <div className="niceeval-table-wrap" style={{ overflowX: "auto" }}>
                <table>
                  <thead>
                    <tr>
                      <th>{t("current.eval")}</th>
                      <th>{t("current.attempt")}</th>
                      <th>{t("experimentList.result")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={`${row.slot.evalId}:${row.slot.attemptOrdinal}`}>
                        <th scope="row">{row.slot.evalId}</th>
                        <td>{row.slot.attemptOrdinal}</td>
                        <td>
                          <ResultCell row={row} locale={locale} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
            {gaps > 0 ? (
              <p>
                {t("current.next")}{" "}
                <CopyButton text={`niceeval exp ${experiment.experimentId} --dry`} className={undefined}>
                  <code>niceeval exp {experiment.experimentId} --dry</code>
                </CopyButton>
              </p>
            ) : null}
          </section>
        ))}
      </section>
      {history.length === 0 ? null : (
        <section className="niceeval-report niceeval-section" aria-label={t("current.history")}>
          <h2 className="niceeval-section-title">{t("current.history")}</h2>
          <ul>
            {history.map((slot) => (
              <li key={`${slot.experimentId}:${slot.evalId}:${slot.attemptOrdinal}`}>
                {slot.experimentId} · {slot.evalId} · {t("current.attempt")} {slot.attemptOrdinal} ·{" "}
                {slot.locator === null ? (
                  <a href={`#/run/${encodeURIComponent(slot.sourceRunId)}`}>{slot.sourceRunId}</a>
                ) : (
                  <a href={attemptHref(slot.locator)}>{slot.locator}</a>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
