import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { CostGaps } from "../../components/primitives/cost-gaps.tsx";
import { Grid } from "../../components/primitives/index.tsx";
import type { Trace, Usage } from "../model/documents.ts";
import { toolCallCount } from "../model/trace.ts";
import { Kpi } from "./summary.tsx";

export function AttemptUsage({ usage, trace }: { readonly usage: Usage; readonly trace: Trace }): ReactElement {
  const { t } = useTranslation();
  const archivedTokens = [t("usage.inputTotal"), usage.totals.inputTotalTokens] as const;
  const rows: (readonly [string, string])[] = [
    ...(trace.conversation.state === "not-archived"
      ? []
      : ([
          ["turns", String(trace.conversation.turns.length + trace.conversation.omittedTurnCount)],
          ["tool calls", String(toolCallCount(trace))],
        ] as const)),
    ...(usage.state === "not-archived"
      ? ([archivedTokens, [t("usage.output"), usage.totals.outputTokens]] as const).map(
          ([label, total]): readonly [string, string] => [
            label,
            total?.value == null ? t("cell.metricUnavailable") : total.value.toLocaleString(),
          ],
        )
      : []),
    ...usage.observations.map((item): readonly [string, string] => {
      if (item.kind === "token-bucket") return [`${item.provider} ${item.bucket}`, item.tokens.toLocaleString()];
      if (item.kind === "request") return [`${item.provider} ${item.requestKind}`, "1"];
      return [`${item.provider} cost`, `${item.amount} ${item.currency}`];
    }),
  ];
  return (
    <Grid className="niceeval-usage-table">
      {rows.map(([label, value], index) => (
        <Kpi key={`${label}:${index}`} label={label} value={value} />
      ))}
    </Grid>
  );
}

function CacheReadUsage({ report }: { readonly report: Usage["cacheRead"] }): ReactElement {
  const { t } = useTranslation();
  const rows = [
    { label: t("usage.cacheTotal"), summary: report.total },
    ...report.roles.map((summary) => ({
      label: `${t("usage.role")}: ${summary.modelRole ?? t("usage.notRecorded")}`,
      summary,
    })),
  ];
  const table = (values: typeof rows) => (
    <div className="niceeval-table-wrap" style={{ overflowX: "auto" }}>
      <table aria-label={t("usage.cacheReadRate")}>
        <thead>
          <tr>
            {(
              [
                "usage.cacheScope",
                "usage.cacheReadRate",
                "usage.cacheCoverage",
                "usage.cacheCollection",
                "usage.cacheReasons",
              ] as const
            ).map((key) => (
              <th key={key} scope="col">
                {t(key)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {values.map(({ label, summary }, index) => (
            <tr key={index}>
              <th scope="row">{label}</th>
              <td>
                {summary.rate.state === "exact"
                  ? `${(summary.rate.value * 100).toFixed(2)}%`
                  : t("cell.metricUnavailable")}
              </td>
              <td>
                {summary.coveredCalls}/{summary.recordedCalls}
              </td>
              <td>{t(summary.collectionComplete ? "usage.cacheComplete" : "usage.cacheIncomplete")}</td>
              <td>{summary.reasons.join(", ") || "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <section aria-label={t("usage.cacheReadRate")}>
      <h4>{t("usage.cacheReadRate")}</h4>
      {table(rows)}
      <details>
        <summary>{t("usage.cacheReadByModel")}</summary>
        {table(
          report.models.map((summary) => ({
            label: `${summary.modelRole ?? t("usage.notRecorded")} / ${summary.provider ?? t("usage.notRecorded")} / ${summary.model ?? t("usage.notRecorded")}`,
            summary,
          })),
        )}
      </details>
    </section>
  );
}

export function ExternalUsage({ usage }: { readonly usage: Usage }): ReactElement {
  const { t } = useTranslation();
  const configured = usage.configuredModels;
  const groups = usage.modelGroups;
  const costs = usage.totals.costs;
  const judgeTotals = "totals" in usage.judgeUsage ? usage.judgeUsage.totals : undefined;
  const jsonStyle = { maxHeight: "24rem", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } as const;
  const tokenValue = (metric: { readonly value: number | null; readonly state: string }): string =>
    `${metric.value ?? "—"} (${metric.state})`;
  const costSource = (source: "reported" | "estimated" | "mixed"): string => {
    switch (source) {
      case "reported":
        return t("cell.costReported");
      case "estimated":
        return t("cell.costEstimated");
      default:
        return t("cell.costMixed");
    }
  };
  const recordedCalls = (count: number | null): string => {
    if (count === null) return "—";
    if (count === 0) return `0 (${t("usage.noRecordedCalls")})`;
    return String(count);
  };
  function configuredModels(): ReactElement {
    if (configured.state !== "available") return <p>{t("usage.notRecorded")}</p>;
    if (configured.bindings.length === 1 && configured.bindings[0].modelRole === "default") {
      const defaultBinding = configured.bindings[0];
      return (
        <Grid className="">
          <Kpi label={`${t("usage.configuredModel")} (default)`} value={defaultBinding.model ?? "—"} />
          {defaultBinding.reasoningEffort === null ? null : (
            <Kpi label={t("usage.effort")} value={defaultBinding.reasoningEffort} />
          )}
          <Kpi label={t("usage.recordedCalls")} value={recordedCalls(defaultBinding.recordedCalls)} />
        </Grid>
      );
    }
    if (configured.bindings.length === 0) return <p>{t("usage.configuredRoleCount", { count: 0 })}</p>;
    return (
      <div className="niceeval-table-wrap" style={{ overflowX: "auto" }}>
        <table aria-label={t("usage.configuredModels")}>
          <thead>
            <tr>
              {(["usage.role", "usage.configuredModel", "usage.effort", "usage.recordedCalls"] as const).map((key) => (
                <th key={key} scope="col">
                  {t(key)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {configured.bindings.map((binding) => (
              <tr key={binding.modelRole}>
                <th scope="row">{binding.modelRole}</th>
                <td>{binding.model ?? "—"}</td>
                <td>{binding.reasoningEffort ?? "—"}</td>
                <td>{recordedCalls(binding.recordedCalls)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <section aria-label={t("usage.external")}>
      {usage.totalCosts.values.length === 0 && usage.totalCosts.state !== "complete" ? (
        <p>
          <strong>{t("attempt.cost")}</strong> {t("cell.metricUnavailable")}
          {usage.totalCosts.gaps.length === 0
            ? ""
            : ` · ${usage.totalCosts.gaps.map((gap) => t(`usage.gap.${gap.reason}`)).join("; ")}`}
        </p>
      ) : (
        <>
          <h3>{t(usage.totalCosts.state === "complete" ? "usage.totalCosts" : "usage.totalKnownSubtotal")}</h3>
          <p>{t(usage.totalCosts.state === "complete" ? "usage.costComplete" : "usage.costIncomplete")}</p>
          <CostGaps costs={usage.totalCosts} />
          {usage.totalCosts.values.length === 0 ? <p>{t("usage.noRecordedCharges")}</p> : null}
          {usage.totalCosts.values.map((cost) => (
            <p key={cost.currency}>
              {cost.value} {cost.currency} · {costSource(cost.source)}
            </p>
          ))}
        </>
      )}
      <details>
        <summary>{t("usage.external")}</summary>
        {usage.totalCosts.values.length === 0 && usage.totalCosts.state !== "complete" ? (
          <CostGaps costs={usage.totalCosts} />
        ) : null}
        <p>
          {usage.state}
          {usage.coverage === undefined ? "" : ` · ${usage.coverage}`}
        </p>
        <CacheReadUsage report={usage.cacheRead} />
        <h4>{t("usage.configuredModels")}</h4>
        {configuredModels()}
        <h4>{t("usage.actualModels")}</h4>
        <p>
          {groups.state} · {groups.basis} ·{" "}
          {t("usage.groupPreview", {
            shown: groups.groups.length,
            total: groups.totalGroupCount ?? "—",
            omitted: groups.omittedGroupCount,
          })}
          {groups.groupsTruncated ? ` · ${t("attempt.truncated")}` : ""}
        </p>
        {"reason" in groups && groups.reason !== undefined ? <p>{groups.reason}</p> : null}
        {groups.state !== "available" ? (
          <p>{t("cell.metricUnavailable")}</p>
        ) : (
          <div className="niceeval-table-wrap" style={{ overflowX: "auto" }}>
            <table aria-label={t("usage.actualModels")}>
              <thead>
                <tr>
                  {(
                    [
                      "usage.role",
                      "usage.servingProvider",
                      "usage.actualModel",
                      "usage.recordedCalls",
                      "usage.tokens",
                      "usage.applicationCost",
                    ] as const
                  ).map((key) => (
                    <th key={key} scope="col">
                      {t(key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {groups.groups.map((group) => (
                  <tr key={JSON.stringify([group.modelRole, group.provider, group.model])}>
                    <th scope="row">{group.modelRole ?? t("usage.notRecorded")}</th>
                    <td>{group.provider ?? t("usage.notRecorded")}</td>
                    <td>{group.model ?? t("usage.notRecorded")}</td>
                    <td>{group.recordedCalls}</td>
                    <td>
                      {t("usage.inputTotal")}: {tokenValue(group.tokens.inputTotalTokens)}
                      <br />
                      {t("usage.output")}: {tokenValue(group.tokens.outputTokens)}
                      <br />
                      {t("usage.totalTokens")}: {tokenValue(group.tokens.totalTokens)}
                    </td>
                    <td>
                      {group.costs.values.length === 0
                        ? t("cell.metricUnavailable")
                        : group.costs.values.map((cost) => (
                            <div key={cost.currency}>
                              {cost.value} {cost.currency} · {costSource(cost.source)} · {group.costs.state}
                              {group.costs.state === "partial" ? ` · ${t("usage.knownSubtotal")}` : ""}
                              <br />
                              {t("usage.coverage", { covered: cost.coveredCalls, total: group.costs.totalCalls })} ·{" "}
                              {t("usage.costOrigins", { reported: cost.reportedCalls, estimated: cost.estimatedCalls })}
                            </div>
                          ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <h4>{t("usage.judgeUsage")}</h4>
        {judgeTotals !== undefined ? (
          <>
            <p>
              {judgeTotals.requests.value === 0 && judgeTotals.requests.state === "available"
                ? t("usage.noJudgeCalls")
                : `${t("usage.physicalCalls")}: ${tokenValue(judgeTotals.requests)}`}
            </p>
            <p>
              {t("usage.inputTotal")}: {tokenValue(judgeTotals.inputTotalTokens)} · {t("usage.output")}:{" "}
              {tokenValue(judgeTotals.outputTokens)} · {t("usage.totalTokens")}: {tokenValue(judgeTotals.totalTokens)}
            </p>
            <p>{judgeTotals.costs.state}</p>
            {judgeTotals.costs.values.map((cost) => (
              <p key={cost.currency}>
                {cost.value} {cost.currency} · {costSource(cost.source)} ·{" "}
                {t("usage.coverage", { covered: cost.coveredCalls, total: judgeTotals.costs.totalCalls })}
              </p>
            ))}
          </>
        ) : (
          <p>
            {t("cell.metricUnavailable")} · {"reason" in usage.judgeUsage ? usage.judgeUsage.reason : ""}
          </p>
        )}
        {usage.source === "adapter" ? (
          <>
            <h4>{t("usage.applicationCost")}</h4>
            <Grid className="">
              {(
                [
                  ["usage.input", usage.totals.inputTokens],
                  ["usage.output", usage.totals.outputTokens],
                  ["usage.requests", usage.totals.requests],
                ] as const
              ).map(([label, metric]) => (
                <Kpi key={label} label={t(label)} value={tokenValue(metric)} />
              ))}
            </Grid>
            {costs === undefined || costs.values.length === 0 ? (
              <p>
                {t("usage.applicationCost")}: {t("cell.metricUnavailable")}
              </p>
            ) : null}
            {costs?.values.map((cost) => (
              <p key={cost.currency}>
                {cost.value} {cost.currency} · {costSource(cost.source)} · {costs.state}
                {costs.state === "partial" ? ` · ${t("usage.knownSubtotal")}` : ""} ·{" "}
                {t("usage.coverage", { covered: cost.coveredCalls, total: costs.totalCalls })}
              </p>
            ))}
            <details>
              <summary>
                {t("usage.calls")} ({usage.calls?.length ?? 0}; {usage.omittedCallCount ?? 0} {t("attempt.truncated")})
              </summary>
              <pre style={jsonStyle}>{JSON.stringify(usage.calls ?? [], null, 2)}</pre>
            </details>
            <details>
              <summary>{t("usage.prices")}</summary>
              <pre style={jsonStyle}>{JSON.stringify(usage.priceReceipts ?? null, null, 2)}</pre>
            </details>
          </>
        ) : null}
        {usage.limitations.length === 0 ? null : (
          <pre style={jsonStyle}>{JSON.stringify(usage.limitations, null, 2)}</pre>
        )}
      </details>
    </section>
  );
}
