import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";

import type { InspectionSuccessDocumentFor } from "@niceeval/inspection/public.ts";
import { CostGaps } from "../components/primitives/cost-gaps.tsx";
import { Grid } from "../components/primitives/index.tsx";
import { Loaded } from "../components/section.tsx";
import { useInspectionQuery } from "../data/index.ts";
import { experimentOperation } from "../data/operations.ts";

type CostSummary = InspectionSuccessDocumentFor<"experiment.get">["experiment"]["costSummary"];
type CostSource = CostSummary["totalCosts"]["values"][number]["source"];

const SOURCE_TEXT = {
  reported: "cell.costReported",
  estimated: "cell.costEstimated",
  mixed: "cell.costMixed",
} as const satisfies Record<CostSource, string>;

export function ExperimentCosts({ experimentId }: { readonly experimentId: string }): ReactElement {
  const query = useInspectionQuery<"experiment.get">(experimentOperation(experimentId));
  return <Loaded query={query}>{({ experiment }) => <Costs summary={experiment.costSummary} />}</Loaded>;
}

function Costs({ summary }: { readonly summary: CostSummary }): ReactElement {
  const { t } = useTranslation();
  const { totalCosts, coverage } = summary;
  const complete = totalCosts.state === "complete";
  const title = t(complete ? "experimentCost.totalCosts" : "experimentCost.knownSubtotal");
  if (totalCosts.values.length === 0)
    return (
      <section className="niceeval-report niceeval-section" aria-label={title}>
        <p>
          {title}: {t(complete ? "usage.noRecordedCharges" : "cell.metricUnavailable")}
        </p>
        <CostGaps costs={totalCosts} />
      </section>
    );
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
      {totalCosts.values.map((cost) => (
        <p key={cost.currency}>
          {cost.value} {cost.currency} · {t(SOURCE_TEXT[cost.source])}
        </p>
      ))}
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
