import { Fragment, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { InspectionSuccessDocumentFor } from "../../../../../inspection/public.ts";
import { uncountedVerdicts } from "../../../../../inspection/uncounted-verdicts.ts";
import { CopyButton } from "../components/CopyButton.tsx";
import { Grid } from "../components/primitives/index.tsx";
import { formatMetricScalar, metricStateText } from "../components/format.ts";
import type { Locale } from "../shell/types.ts";
import { ExperimentCosts } from "./ExperimentCosts.tsx";
import {
  currentBlockers,
  currentExperimentRows,
  describeChange,
  type ClosedOverview,
  type CurrentResultRow,
} from "./model.ts";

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

const VISIBLE_CHANGES = 3;

function gapText(slot: Extract<ProjectSlot, { state: "gap" }>, t: TFunction): string {
  function changes(): string {
    if (slot.explanation?.kind !== "changed") return t("current.change.unexplained");
    const { deltas } = slot.explanation;
    const visible = deltas.slice(0, VISIBLE_CHANGES).map((change) => {
      const { text, ...values } = describeChange(change);
      return t(`current.change.${text}`, values);
    });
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
  const verdicts = project.totals.verdict.tally;
  const experiments = currentExperimentRows(project);
  const blockers = currentBlockers(project);
  const unknown = experiments.reduce((total, group) => total + group.unknown, 0);
  const sourceReviewed = project.plannedAttempts.filter(isSourceReviewedSlot).length;
  const uncounted = uncountedVerdicts(project);
  const quality = project.totals.evaluationKind === "pass" ? project.totals.verdict.passRate : project.totals.score;
  return (
    <>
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
            {uncounted.length === 0 ? null : (
              <span className="niceeval-kpi-note">
                {t("current.uncounted", {
                  verdicts: uncounted.map(({ verdict, count }) => `${count} ${t(`verdict.${verdict}`)}`).join("; "),
                })}
              </span>
            )}
          </div>
          <div className="niceeval-kpi">
            <span className="niceeval-kpi-label">
              {t(project.totals.evaluationKind === "pass" ? "experimentList.passRate" : "experimentList.totalScore")}
            </span>
            <span className="niceeval-kpi-value">
              {metricText(
                quality,
                locale,
                t("current.partialOf", { samples: quality.samples, total: quality.total }),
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
      {experiments.every(({ attention }) => attention.length === 0) ? null : (
        <section className="niceeval-report niceeval-section" aria-label={t("results.attention")}>
          <h2 className="niceeval-section-title">{t("results.attention")}</h2>
          {experiments
            .filter(({ attention }) => attention.length > 0)
            .map((group) => (
              <Attention
                key={group.experiment.experimentId}
                group={group}
                only={experiments.length === 1}
                locale={locale}
              />
            ))}
        </section>
      )}
      {children}
      {experiments.length === 1 && experiments[0]!.covered > 0 ? (
        <ExperimentCosts experimentId={experiments[0]!.experiment.experimentId} />
      ) : null}
    </>
  );
}

function Attention({
  group: { experiment, rows, attention, covered, gaps, unknown, failing },
  only,
  locale,
}: {
  readonly group: ReturnType<typeof currentExperimentRows>[number];
  /** The summary cards already count the only Experiment on the page. */
  readonly only: boolean;
  readonly locale: Locale;
}): ReactElement {
  const { t } = useTranslation();
  const { experimentId } = experiment;
  const counts = [
    `${t("current.covered")} ${covered}/${rows.length}`,
    ...(gaps > 0 ? [`${t("current.gaps")} ${gaps}`] : []),
    ...(unknown > 0 ? [`${t("current.unknown")} ${unknown}`] : []),
  ];
  const commands = [
    ...(failing > 0 ? [`niceeval exp ${experimentId} --rerun`] : []),
    ...(gaps > 0 ? [`niceeval exp ${experimentId} --dry`] : []),
  ];
  return (
    <section aria-label={experimentId}>
      <details open={only || failing > 0}>
        <summary>
          <strong>{experimentId}</strong>
          {only ? null : ` · ${counts.join(" · ")}`}
          {only || failing === 0 ? null : (
            <span className="niceeval-verdict-failed">
              {" "}
              · {t("current.failing")} {failing}
            </span>
          )}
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
              {attention.map((row) => (
                <tr key={`${row.slot.evalId}:${row.slot.attemptOrdinal}`}>
                  <th scope="row">{row.slot.evalId}</th>
                  <td>{row.slot.attemptOrdinal + 1}</td>
                  <td>
                    <ResultCell row={row} locale={locale} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      {commands.length === 0 ? null : (
        <p>
          {t("current.next")}{" "}
          {commands.map((command) => (
            <Fragment key={command}>
              <CopyButton text={command} className={undefined}>
                <code>{command}</code>
              </CopyButton>{" "}
            </Fragment>
          ))}
        </p>
      )}
    </section>
  );
}
