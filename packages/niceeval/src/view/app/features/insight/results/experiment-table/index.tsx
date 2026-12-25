import { lazy, Suspense, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { canonicalAttemptHref, TableContentView } from "../../components/TableContentView.tsx";
import type { ReportLocale } from "../../components/locale.ts";
import {
  experimentListEvaluationKindComposition,
  sortExperimentListItems,
  type ExperimentListItem,
} from "./compute.ts";
import { experimentListContent } from "./content.ts";

const QualityCostScatter = lazy(() => import("./quality-cost-scatter.tsx"));

/** Cost against quality for each Experiment, then the Experiment → Eval → Attempt hierarchy. */
export function ExperimentResults({
  experiments,
  locale,
}: {
  readonly experiments: readonly ExperimentListItem[];
  readonly locale: ReportLocale;
}): ReactNode {
  const { t } = useTranslation();
  const items = sortExperimentListItems(experiments);
  const qualityKind = experimentListEvaluationKindComposition(items) === "pass" ? "pass" : "points";
  return (
    <section className="niceeval-report niceeval-section" aria-label={t("nav.experiments")}>
      <h2 className="niceeval-section-title">{t("nav.experiments")}</h2>
      <div className="niceeval-quality-cost-comparison">
        <Suspense fallback={<p role="status">{t("report.loading")}</p>}>
          <QualityCostScatter items={items} kind={qualityKind} locale={locale} />
        </Suspense>
      </div>
      <TableContentView
        data={experimentListContent(items)}
        sort="summary"
        searchable
        locale={locale}
        hrefForLocator={canonicalAttemptHref}
        className=""
      />
    </section>
  );
}
