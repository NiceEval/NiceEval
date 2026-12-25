import type { InspectionSuccessDocumentFor } from "../../../../../inspection/public.ts";
import { closeAdapterIdentity, type ClosedAdapterIdentity } from "../data/adapter-identity.ts";
import type { MetricValue, Verdict } from "../components/cell.tsx";
import { projectMetric } from "../results/model.ts";

type Run = InspectionSuccessDocumentFor<"run.get">["run"];

export interface RunPageModel {
  readonly runId: string;
  readonly experimentId: string;
  readonly displayName: string;
  readonly state: Run["value"]["state"];
  readonly startedAt: number;
  readonly adapter: ClosedAdapterIdentity | undefined;
  readonly diagnostics: Run["diagnostics"];
  /** Failures first, then positions without a verdict, then the rest; each part by Eval and Attempt number. */
  readonly members: readonly RunMemberModel[];
}

export interface RunMemberModel {
  readonly plannedAttemptId: string;
  readonly evalId: string;
  readonly attemptNumber: number;
  readonly state: Run["plannedAttempts"][number]["state"];
  readonly locator: string | undefined;
  /** The Run that executed a carried or accepted Attempt; undefined when it was executed here. */
  readonly sourceRunId: string | undefined;
  readonly verdict: Verdict | undefined;
  readonly score: MetricValue;
  readonly durationMs: MetricValue;
  readonly costUSD: MetricValue;
}

function attentionRank({ verdict }: RunMemberModel): number {
  if (verdict === "failed" || verdict === "errored") return 0;
  return verdict === undefined ? 1 : 2;
}

export function closeRun(document: InspectionSuccessDocumentFor<"run.get">): RunPageModel {
  const { value, diagnostics, plannedAttempts } = document.run;
  const { runId, experimentId } = value;
  const members = plannedAttempts.map((member): RunMemberModel => {
    const published = member.publication.state === "published" ? member.publication : undefined;
    return {
      plannedAttemptId: member.plannedAttemptId,
      evalId: member.evalId,
      attemptNumber: member.attemptOrdinal + 1,
      state: member.state,
      locator: published?.attemptLocator,
      sourceRunId: published === undefined || published.originRunId === runId ? undefined : published.originRunId,
      verdict: member.verdict ?? undefined,
      score: projectMetric(member.score),
      durationMs: projectMetric(member.durationMs),
      costUSD: projectMetric(member.costUSD),
    };
  });
  return {
    runId,
    experimentId,
    displayName:
      document.selection.selectedRuns?.find((summary) => summary.runId === runId)?.displayName ?? experimentId,
    state: value.state,
    startedAt: value.startedAt,
    adapter: closeAdapterIdentity(value.context?.execution.adapter),
    diagnostics,
    members: members.sort(
      (left, right) =>
        attentionRank(left) - attentionRank(right) ||
        left.evalId.localeCompare(right.evalId) ||
        left.attemptNumber - right.attemptNumber,
    ),
  };
}
