import type {
  CommandEvidenceItem,
  ConversationEntry,
  ConversationTurn,
} from "../../components/primitives/conversation.tsx";
import type { WaterfallContent, WaterfallNode } from "../../components/primitives/waterfall.tsx";
import type { Timing, Trace, TraceDetail } from "./documents.ts";
import { conversationAnchor } from "./matcher.ts";

export type OutlineItem = Trace["conversation"]["items"][number];
type DetailItem = Extract<TraceDetail, { readonly kind: "item" }>["item"];
type CommandDetail = Extract<TraceDetail, { readonly kind: "command" }>;

const TURN_VERDICTS = {
  completed: "passed",
  failed: "failed",
  cancelled: "skipped",
  interrupted: "errored",
} as const;

export function conversationTurns(
  turns: Trace["conversation"]["turns"],
  itemsOf: (turnId: string) => readonly (OutlineItem | DetailItem)[],
  isPartial: (turnId: string) => boolean,
): readonly ConversationTurn[] {
  return turns.map((turn) => ({
    key: turn.turnId,
    label: `Turn ${turn.sequence}`,
    verdict: turn.outcome in TURN_VERDICTS ? TURN_VERDICTS[turn.outcome as keyof typeof TURN_VERDICTS] : undefined,
    entries: itemsOf(turn.turnId).map(conversationEntry),
    partial: isPartial(turn.turnId),
  }));
}

/** Tool calls of the whole Attempt; the outline itself holds only its first items. */
export function toolCallCount(trace: Trace): number {
  const listed = trace.conversation.items.filter((item) => item.kind === "tool-call").length;
  const { ids, omittedIdCount } = trace.identityIndex.toolOccurrenceIds;
  return Math.max(listed, ids.length + omittedIdCount);
}

function conversationEntry(item: OutlineItem | DetailItem): ConversationEntry {
  const toolOccurrenceId = item.kind === "tool-call" || item.kind === "tool-result" ? item.toolOccurrenceId : undefined;
  const eventId = "eventId" in item ? item.eventId : undefined;
  return {
    id: item.itemId,
    itemIds: [item.itemId],
    kind: entryKind(item),
    preview: itemText(item),
    anchor:
      toolOccurrenceId !== undefined
        ? conversationAnchor({ kind: "tool-occurrence", toolOccurrenceId })
        : eventId === undefined
          ? undefined
          : conversationAnchor({ kind: "event", eventId }),
    failed: item.kind === "tool-result" && (item.outcome === "failed" || item.outcome === "rejected"),
    callPhase: item.kind === "tool-call" ? "started" : item.kind === "tool-result" ? "finished" : undefined,
    callId: toolOccurrenceId,
    callOutcome: item.kind === "tool-result" ? item.outcome : undefined,
  };
}

function entryKind(item: OutlineItem | DetailItem): string {
  if (item.kind === "message") return item.role;
  if (item.kind === "other") return item.type;
  return item.kind === "tool-call" || item.kind === "tool-result" ? "tool" : item.kind;
}

export function itemText(item: OutlineItem | DetailItem): string {
  switch (item.kind) {
    case "message":
      return item.text;
    case "tool-call":
      return `${item.tool} ${item.input}`.trim();
    case "tool-result":
      return item.output;
    case "input-request":
      return item.response === null ? item.prompt : `${item.prompt}\n${item.response}`;
    default:
      return item.summary;
  }
}

export function commandEvidence(command: CommandDetail): CommandEvidenceItem {
  const { outcome, invocation } = command;
  const exitCode = outcome.kind === "exited" ? outcome.exitCode : undefined;
  return {
    commandId: command.commandId,
    phase: command.phase,
    display:
      invocation.kind === "shell" ? invocation.command : [invocation.executable, ...invocation.arguments].join(" "),
    result: outcome.kind === "exited" ? `exit ${outcome.exitCode}` : `${outcome.kind}: ${outcome.reason}`,
    classification:
      exitCode === 0 ? "succeeded" : exitCode !== undefined && command.checked !== false ? "failed" : "observed",
    stdout: command.stdout.text,
    stderr: command.stderr.text,
  };
}

export function timingWaterfall(timing: Timing, locator: string): WaterfallContent {
  if (timing.activities.length === 0) return [];
  const children = new Map<string | null, Timing["activities"][number][]>();
  for (const activity of timing.activities) {
    const siblings = children.get(activity.parentActivityId) ?? [];
    siblings.push(activity);
    children.set(activity.parentActivityId, siblings);
  }
  const node = (activity: Timing["activities"][number]): WaterfallNode => ({
    key: activity.activityId,
    label: activity.label,
    kind: activity.phase,
    startOffsetMs: activity.startOffsetMs,
    durationMs: activity.durationMs,
    failed: activity.outcome === "failed",
    children: (children.get(activity.activityId) ?? []).map(node),
    open: false,
  });
  return [
    {
      key: locator,
      label: locator,
      durationMs: timingSpan(timing),
      nodes: (children.get(null) ?? []).map(node),
      locator,
      href: undefined,
    },
  ];
}

export function timingSpan(timing: Timing): number {
  return Math.max(...timing.activities.map((activity) => activity.startOffsetMs + activity.durationMs));
}
