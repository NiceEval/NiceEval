// @concord-file
// @concord-implements docs/feature/inspection/README.md
// @concord-implements docs/feature/inspection/cli.md
import type { ModelRolesWire } from "../model-roles.ts";
import { projectAdapterModelUsage } from "../o11y/adapter-usage-projection.ts";
import type { RecordedTotalUsageCosts } from "../o11y/cost-gaps.ts";
import { combineTotalUsageCosts } from "../o11y/judge-usage-projection.ts";
import { canonicalDecimalFromNumber } from "../record/family/adapter-usage/pricing.ts";
import { isSessionScopeId } from "../record/family/source-receipt/model.ts";
import { compareCanonicalIdentity } from "../record/model/identifiers.ts";
import type { ArchivedAttempt, ArchivedConversation, ArchivedGrading } from "../run/archive/index.ts";
import { archivedAttemptOf, archivedConversationOf, archivedGradingOf, archivedRunOf } from "./archived.ts";
import { InspectionSha256 } from "./bytes.ts";
import type { ResolvedInspectionAttempt } from "./facts.ts";
import type {
  InspectionAttemptResult,
  InspectionAttemptUsageResult,
  InspectionSourcesResult,
  JudgeUsage,
} from "./results.ts";
import type { ArchivedTraceInput, ConversationItem, ConversationRead, ConversationTurn } from "./trace.ts";

type ArchivedCosts = ArchivedAttempt["costs"];
type ArchivedItem = ArchivedConversation["turns"][number]["items"][number];

export const NOT_ARCHIVED_DIFF = { state: "not-archived", windows: [] } as const;

export const NOT_ARCHIVED_SOURCES: InspectionSourcesResult = {
  state: "not-archived",
  items: [],
  hasMore: false,
  omittedItemCount: 0,
  assertions: { state: "not-archived", sourceSites: [], hasMoreSourceSites: false, omittedSourceSiteCount: 0 },
};

/** What an archive can still say about each section of an Attempt. */
export function archivedSections(resolved: ResolvedInspectionAttempt): InspectionAttemptResult["sections"] {
  const conversation = archivedConversationState(resolved);
  const none = { state: "not-archived" } as const;
  return {
    assertions: none,
    // The conversation is the only part of the trace that an archive keeps.
    trace: { state: conversation === "available" || conversation === "partial" ? "partial" : "not-archived" },
    sources: none,
    diff: none,
    artifacts: none,
    timing: none,
    usage: none,
    conversation: { state: conversation },
    commands: none,
    diagnostics: none,
  };
}

function archivedConversationState(
  resolved: ResolvedInspectionAttempt,
): InspectionAttemptResult["sections"]["conversation"]["state"] {
  const read = archivedConversationRead(resolved);
  if (read.state !== "available") return read.state === "not-recorded" ? "not-recorded" : "not-archived";
  return read.value.collection.state === "complete" ? "available" : "partial";
}

/** Undefined for an Attempt with full evidence. */
export function archivedTraceInput(resolved: ResolvedInspectionAttempt): ArchivedTraceInput | undefined {
  if (archivedAttemptOf(resolved) === undefined) return undefined;
  const { originRunId, attemptId } = resolved.attempt;
  return { originAttempt: `archive:${originRunId}:${attemptId}`, conversation: archivedConversationRead(resolved) };
}

function archivedConversationRead(resolved: ResolvedInspectionAttempt): ConversationRead {
  const attempt = archivedAttemptOf(resolved);
  // Without either field the Run never collected a conversation, which is not the archive's doing.
  if (attempt?.conversation === undefined && attempt?.conversationOmitted === undefined)
    return { state: "not-recorded" };
  const conversation = archivedConversationOf(resolved);
  if (conversation === undefined) return { state: "not-archived" };
  return {
    state: "available",
    value: {
      collection: { state: conversation.coverage, limitations: [] } as Extract<
        ConversationRead,
        { readonly state: "available" }
      >["value"]["collection"],
      segments: conversationTurns(resolved.attempt.attemptId, conversation),
    },
    contentMetadata: new WeakMap(),
  };
}

const ENTITY_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const ENTITY_ID_LENGTH = 26;

/** An archive has no IDs for turns and items. Their position names them, so that a detail can be opened again. */
function entityId(prefix: string, ...position: readonly (string | number)[]): string {
  const digest = new InspectionSha256()
    .update(new TextEncoder().encode(JSON.stringify([prefix, ...position])))
    .digestHex();
  let bits = BigInt(`0x${digest}`);
  let id = "";
  while (id.length < ENTITY_ID_LENGTH) {
    id += ENTITY_ID_ALPHABET[Number(bits & 31n)];
    bits >>= 5n;
  }
  return `${prefix}_${id}`;
}

function conversationTurns(attemptId: string, { turns }: ArchivedConversation): readonly ConversationTurn[] {
  const sequences = new Map<string, number>();
  return turns.map((turn, turnIndex) => {
    const items = turn.items.flatMap((item, itemIndex) =>
      conversationItems(item).map((fields, part) => {
        const sessionSequence = (sequences.get(turn.session) ?? 0) + 1;
        sequences.set(turn.session, sessionSequence);
        return {
          ...fields,
          ...(item.kind === "tool" ? toolIdentity(entityId("tool", attemptId, turnIndex, itemIndex), part) : {}),
          itemId: entityId("item", attemptId, turnIndex, itemIndex, part),
          eventId: entityId("event", attemptId, turnIndex, itemIndex, part),
          sessionSequence,
        } as ConversationItem;
      }),
    );
    return {
      turnId: entityId("turn", attemptId, turnIndex),
      sequence: turnIndex + 1,
      sessionId: isSessionScopeId(turn.session) ? turn.session : entityId("session", attemptId, turn.session),
      outcome: turn.status,
      terminal: { state: "not-archived" },
      usage: [],
      items,
    } as unknown as ConversationTurn;
  });
}

const toolIdentity = (toolOccurrenceId: string, part: number) =>
  part === 0 ? { toolOccurrenceId } : { occurrence: { state: "exact", toolOccurrenceId } };

const TEXT_ONLY_KINDS = new Set(["thinking-summary", "compaction", "context-injection"]);

function conversationItems(item: ArchivedItem): readonly object[] {
  switch (item.kind) {
    case "message":
      return [item];
    case "tool":
      return [
        { kind: "tool-start", tool: item.name, inputSummary: item.inputSummary },
        // Without a known outcome the call has no result to show.
        ...(item.outcome === "unknown"
          ? []
          : [{ kind: "tool-finish", outcome: item.outcome, outputSummary: item.outputSummary }]),
      ];
    case "other":
      return [TEXT_ONLY_KINDS.has(item.type) ? { kind: item.type, summary: item.summary } : item];
  }
}

/** The totals that an archive keeps. Calls, turns and model groups are not in it. */
export function archivedAttemptUsage(
  resolved: ResolvedInspectionAttempt,
): (Omit<InspectionAttemptUsageResult, "totalCosts"> & { readonly totalCosts: RecordedTotalUsageCosts }) | undefined {
  const attempt = archivedAttemptOf(resolved);
  if (attempt === undefined) return undefined;
  const { inputTokens, outputTokens, costs, costComplete } = attempt;
  return {
    ...projectAdapterModelUsage(undefined, archivedModels(resolved), {
      basis: "unavailable",
      reason: "not-archived",
    }),
    turnCacheRead: {
      basis: "turn-observed",
      state: "unavailable",
      value: null,
      reason: "not-archived",
      coveredTurns: 0,
      missingTurns: [],
    },
    judgeUsage: { state: "unavailable", reason: "not-archived" },
    totalCosts: combineTotalUsageCosts([
      sourceCosts("application", costs, costComplete),
      ...judgeCosts(archivedGradingOf(resolved)),
    ]),
    state: "not-archived",
    limitations: [],
    limitationsTruncated: false,
    omittedLimitationCount: 0,
    turns: [],
    turnsTruncated: false,
    omittedTurnCount: 0,
    observations: [],
    totals: {
      inputTotalTokens: tokenTotal(inputTokens),
      inputTokens: tokenTotal(null),
      outputTokens: tokenTotal(outputTokens),
      requests: tokenTotal(null),
      costs: applicationCosts(costs, costComplete),
    },
    hasMore: false,
    omittedObservationCount: 0,
  };
}

/** The Judge costs of one grading, without the application usage of its execution. */
export function archivedGradingUsage(
  resolved: ResolvedInspectionAttempt,
): { readonly judgeUsage: JudgeUsage; readonly totalCosts: RecordedTotalUsageCosts } | undefined {
  const grading = archivedGradingOf(resolved);
  if (grading === undefined) return undefined;
  return {
    judgeUsage: { state: "unavailable", reason: "not-archived" },
    totalCosts: combineTotalUsageCosts(judgeCosts(grading)),
  };
}

const tokenTotal = (value: number | null) =>
  value === null
    ? { state: "unavailable" as const, value, observationCount: 0 }
    : { state: "available" as const, value, observationCount: 1 };

function archivedModels(resolved: ResolvedInspectionAttempt): ModelRolesWire | undefined {
  const conditions = archivedRunOf(resolved.origin)?.conditions;
  if (conditions?.models === undefined && conditions?.model === undefined) return undefined;
  const { model, reasoningEffort } = conditions;
  return Object.fromEntries(
    Object.entries(conditions.models ?? { default: { model, reasoningEffort } }).map(([role, entry]) => [
      role,
      { model: entry.model ?? null, reasoningEffort: entry.reasoningEffort ?? null },
    ]),
  ) as ModelRolesWire;
}

const costValues = (costs: ArchivedCosts) =>
  costs
    .map(({ currency, amount, basis }) => ({ currency, value: canonicalDecimalFromNumber(amount)!, source: basis }))
    .sort((left, right) => compareCanonicalIdentity(left.currency, right.currency));

/** The number of calls behind a total is not archived, so no count is claimed. */
function applicationCosts(
  costs: ArchivedCosts,
  complete: boolean,
): NonNullable<InspectionAttemptUsageResult["totals"]["costs"]> {
  const values = costValues(costs);
  const sources = [...new Set(values.map(({ source }) => source))];
  const incomplete = values.length === 0 ? "unavailable" : "partial";
  return {
    state: complete ? "complete" : incomplete,
    source: sources.length > 1 ? "mixed" : (sources[0] ?? null),
    values: values.map((value) => ({ ...value, coveredCalls: 0, reportedCalls: 0, estimatedCalls: 0 })),
    totalCalls: 0,
  };
}

const judgeCosts = (grading: ArchivedGrading | undefined): readonly RecordedTotalUsageCosts[] =>
  grading === undefined ? [] : [sourceCosts("judge", grading.judgeCosts, grading.judgeCostComplete)];

function sourceCosts(
  source: "application" | "judge",
  costs: ArchivedCosts,
  complete: boolean,
): RecordedTotalUsageCosts {
  const values = costValues(costs);
  const incomplete = values.length === 0 ? "unavailable" : "partial";
  return {
    state: complete ? "complete" : incomplete,
    values,
    missingSources: complete ? [] : [source],
    gaps: complete ? [] : [{ source, reason: "not-archived", models: [] }],
  };
}
