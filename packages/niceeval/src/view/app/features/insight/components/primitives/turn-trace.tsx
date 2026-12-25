import { createContext, useContext, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { sanitizeConversationPreview, type ConversationEntry, type ConversationTurn } from "./conversation.tsx";
import { cx, type ReportLocale } from "./shared.ts";
import { rowStateLabel } from "./matcher-filter-debugger.tsx";
import { useAssertionTraceRow, useTraceReveal } from "./matcher-trace-overlay.tsx";

interface TurnTraceProps {
  readonly turns: readonly ConversationTurn[];
  readonly locale: ReportLocale;
  /** Renders the full detail of one row's items; mounted only while the row is open. */
  readonly renderItem: (itemId: string, view: "preview" | "raw") => ReactNode;
  /** Offers the events of a Turn that the first page left out. */
  readonly renderRest: (turnId: string) => ReactNode;
}

type TraceLane = "input" | "model" | "tools";

interface TraceInteraction {
  turnsCollapsed: boolean;
  setTurnsCollapsed(value: boolean): void;
  callsCollapsed: boolean;
  setCallsCollapsed(value: boolean): void;
  query: string;
  setQuery(value: string): void;
  selected: string | undefined;
  setSelected(value: string | undefined): void;
}
const TraceInteractionContext = createContext<TraceInteraction | undefined>(undefined);
function useTraceInteraction(): TraceInteraction {
  const value = useContext(TraceInteractionContext);
  if (value === undefined) throw new Error("Trace interaction context is missing");
  return value;
}

type TraceEvent = {
  readonly id: string;
  readonly turn: ConversationTurn;
  readonly turnIndex: number;
  readonly entry: ConversationEntry;
  readonly entryIndex: number;
  readonly lane: TraceLane;
  readonly summary: string;
  readonly toolLike: boolean;
};

function text(locale: ReportLocale, english: string, chinese: string): string {
  return locale === "zh-CN" ? chinese : english;
}

function laneFor(kind: string): TraceLane {
  switch (kind.toLowerCase()) {
    case "user":
    case "input":
    case "context":
      return "input";
    case "tool":
    case "subagent":
    case "skill":
      return "tools";
    default:
      return "model";
  }
}

function isToolLike(kind: string): boolean {
  const lane = laneFor(kind);
  return lane === "tools";
}

function callCount(events: readonly TraceEvent[]): number {
  return new Set(events.filter((event) => event.toolLike).map(({ entry }) => entry.callId ?? entry.id)).size;
}

function statusFor(entry: ConversationEntry, locale: ReportLocale): string {
  if (entry.callOutcome === "completed") return text(locale, "Completed", "已完成");
  if (entry.callOutcome === "failed") return text(locale, "Failed", "失败");
  if (entry.callOutcome === "rejected") return text(locale, "Rejected", "已拒绝");
  if (entry.callOutcome === "cancelled") return text(locale, "Cancelled", "已取消");
  if (entry.failed === true) return text(locale, "Failed", "失败");
  if (entry.callPhase === "started") return text(locale, "Started", "已开始");
  if (entry.callPhase === "finished") return text(locale, "Completed", "已完成");
  return text(locale, "Captured", "已捕获");
}

function lifecycleEntriesOf(
  turn: ConversationTurn,
): readonly { readonly entry: ConversationEntry; readonly entryIndex: number }[] {
  const phasesByCallId = new Map<string, { started: number[]; finished: number[] }>();
  for (const [entryIndex, entry] of turn.entries.entries()) {
    const occurrenceId = entry.callId;
    if (occurrenceId === undefined || entry.callPhase === undefined) continue;
    const phases = phasesByCallId.get(occurrenceId) ?? { started: [], finished: [] };
    phases[entry.callPhase].push(entryIndex);
    phasesByCallId.set(occurrenceId, phases);
  }

  const lifecycleByStartedIndex = new Map<number, ConversationEntry>();
  const pairedFinishedIndexes = new Set<number>();
  for (const phases of phasesByCallId.values()) {
    // Public author data is validated structurally, not as a durable ledger. Only
    // coalesce an unambiguous 1:1 lifecycle; duplicate phases remain visible.
    if (phases.started.length !== 1 || phases.finished.length !== 1) continue;
    const startedIndex = phases.started[0]!;
    const finishedIndex = phases.finished[0]!;
    if (finishedIndex <= startedIndex) continue;
    const started = turn.entries[startedIndex]!;
    const finished = turn.entries[finishedIndex]!;
    lifecycleByStartedIndex.set(startedIndex, {
      ...started,
      itemIds: [...started.itemIds, ...finished.itemIds],
      callPhase: "finished",
      callOutcome: finished.callOutcome,
      failed: started.failed || finished.failed,
    });
    pairedFinishedIndexes.add(finishedIndex);
  }

  return turn.entries.flatMap((entry, entryIndex) => {
    if (pairedFinishedIndexes.has(entryIndex)) return [];
    return [{ entry: lifecycleByStartedIndex.get(entryIndex) ?? entry, entryIndex }];
  });
}

function traceEventsOf(turns: readonly ConversationTurn[]): readonly TraceEvent[] {
  return turns.flatMap((turn, turnIndex) =>
    lifecycleEntriesOf(turn).map(({ entry, entryIndex }) => ({
      id: entry.id,
      turn,
      turnIndex,
      entry,
      entryIndex,
      lane: laneFor(entry.kind),
      summary: sanitizeConversationPreview(entry.preview),
      toolLike: isToolLike(entry.kind),
    })),
  );
}

function timelineLaneY(lane: TraceLane): number {
  switch (lane) {
    case "input":
      return 7;
    case "model":
      return 21;
    default:
      return 35;
  }
}

function TraceToolbar({
  turns,
  events,
  locale,
}: {
  turns: readonly ConversationTurn[];
  events: readonly TraceEvent[];
  locale: ReportLocale;
}): ReactElement {
  const calls = callCount(events);
  const interaction = useTraceInteraction();

  return (
    <header
      className="niceeval-trace-toolbar"
      role="toolbar"
      aria-label={text(locale, "Trajectory controls", "轨迹控制")}
    >
      <div className="niceeval-trace-toolbar-main">
        <span className="niceeval-trace-toolbar-title">{text(locale, "Session log", "会话日志")}</span>
        <div className="niceeval-trace-toolbar-actions">
          <button
            type="button"
            className="niceeval-trace-toolbar-button"
            onClick={() => interaction.setTurnsCollapsed(!interaction.turnsCollapsed)}
            aria-pressed={interaction.turnsCollapsed}
            title={text(locale, "Collapse turns", "折叠轮次")}
          >
            <span className="niceeval-trace-toolbar-glyph" aria-hidden="true">
              ⊟
            </span>
            <span>{text(locale, "Turns", "轮次")}</span>
            <b>{turns.length}</b>
          </button>
          <button
            type="button"
            className="niceeval-trace-toolbar-button"
            onClick={() => interaction.setCallsCollapsed(!interaction.callsCollapsed)}
            aria-pressed={interaction.callsCollapsed}
            title={text(locale, "Collapse tool calls", "折叠工具调用")}
            disabled={calls === 0}
          >
            <span className="niceeval-trace-toolbar-glyph" aria-hidden="true">
              ⊟
            </span>
            <span>{text(locale, "Calls", "调用")}</span>
            <b>
              {calls}
              {turns.some(({ partial }) => partial) ? "+" : ""}
            </b>
          </button>
        </div>
      </div>
      <label className="niceeval-trace-search">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="7" cy="7" r="4.25" />
          <path d="m10.25 10.25 3 3" />
        </svg>
        <span className="niceeval-trace-visually-hidden">{text(locale, "Search trajectory", "搜索轨迹")}</span>
        <input
          type="search"
          value={interaction.query}
          onChange={(event) => interaction.setQuery(event.target.value)}
          placeholder={text(locale, "Search", "搜索")}
          aria-label={text(locale, "Search trajectory", "搜索轨迹")}
        />
      </label>
    </header>
  );
}

function TraceTimeline({ events, locale }: { events: readonly TraceEvent[]; locale: ReportLocale }): ReactElement {
  const interaction = useTraceInteraction();
  const width = 100 / Math.max(1, events.length);
  return (
    <section className="niceeval-trace-timeline" aria-label={text(locale, "Trajectory timeline", "轨迹时间线")}>
      <div className="niceeval-trace-timeline-plot">
        <div className="niceeval-trace-timeline-labels" aria-hidden="true">
          <span>{text(locale, "Input / User", "输入 / 用户")}</span>
          <span>{text(locale, "Model / Assistant", "模型 / 助手")}</span>
          <span>{text(locale, "Tools / Tool", "工具 / 工具")}</span>
        </div>
        <svg
          className="niceeval-trace-timeline-track"
          viewBox="0 0 100 50"
          preserveAspectRatio="none"
          aria-hidden={events.length === 0 ? "true" : undefined}
        >
          {events.length === 0 ? (
            <text className="niceeval-trace-timeline-empty" x="50" y="25" textAnchor="middle" dominantBaseline="middle">
              {text(locale, "No captured events", "没有已捕获事件")}
            </text>
          ) : null}
          {events.map((event, index) => {
            const label = `${event.entry.kind}: ${event.summary} · ${event.turn.label}`;
            const toggle = () => interaction.setSelected(interaction.selected === event.id ? undefined : event.id);
            return (
              <g key={event.id}>
                {index === 0 || events[index - 1]?.turn.key !== event.turn.key ? (
                  <line
                    className="niceeval-trace-timeline-boundary"
                    x1={index * width}
                    x2={index * width}
                    y1="0"
                    y2="50"
                    aria-hidden="true"
                  />
                ) : null}
                <g
                  className="niceeval-trace-timeline-span"
                  role="button"
                  tabIndex={0}
                  onClick={toggle}
                  onKeyDown={(keyboardEvent) => {
                    if (keyboardEvent.key === "Enter" || keyboardEvent.key === " ") toggle();
                  }}
                  data-lane={event.lane}
                  data-failed={event.entry.failed ? "true" : undefined}
                  aria-label={label}
                  aria-pressed={interaction.selected === event.id}
                >
                  <title>{label}</title>
                  <rect
                    className="niceeval-trace-timeline-span-geometry"
                    x={index * width}
                    y={timelineLaneY(event.lane)}
                    width={width}
                    height="8"
                    rx="1"
                  />
                </g>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="niceeval-trace-timeline-note">
        {text(
          locale,
          "Events are shown in recorded order at equal width; they carry no individual timing.",
          "事件按记录顺序等宽排列；没有逐事件时长。",
        )}
      </p>
    </section>
  );
}

function TraceEvidence({
  event,
  locale,
  renderItem,
}: {
  event: TraceEvent;
  locale: ReportLocale;
  renderItem: TurnTraceProps["renderItem"];
}): ReactElement {
  const [tab, setTab] = useState<"preview" | "raw">("preview");
  const tabs = [
    ["preview", text(locale, "Preview", "预览")],
    ["raw", text(locale, "Raw", "原始")],
  ] as const;
  return (
    <div className="niceeval-trace-evidence">
      <div className="niceeval-trace-evidence-body">
        <dl className="niceeval-trace-evidence-meta">
          <div>
            <dt>{text(locale, "Source", "来源")}</dt>
            <dd>{event.turn.label}</dd>
          </div>
          <div>
            <dt>{text(locale, "Status", "状态")}</dt>
            <dd>{statusFor(event.entry, locale)}</dd>
          </div>
          {event.entry.callId === undefined ? null : (
            <div>
              <dt>{text(locale, "Call ID", "调用 ID")}</dt>
              <dd>{event.entry.callId}</dd>
            </div>
          )}
        </dl>
        <div
          className="niceeval-trace-evidence-tabs"
          role="tablist"
          aria-label={text(locale, "Record detail tabs", "记录详情标签")}
        >
          {tabs.map(([key, title]) => (
            <button
              key={key}
              type="button"
              role="tab"
              onClick={() => setTab(key)}
              onKeyDown={focusAdjacentTab}
              aria-selected={tab === key}
            >
              {title}
            </button>
          ))}
        </div>
        <section
          className="niceeval-trace-evidence-panel"
          role="tabpanel"
          aria-label={tabs[tab === "preview" ? 0 : 1][1]}
        >
          {event.entry.itemIds.map((itemId) => (
            <div key={itemId} className="niceeval-trace-evidence-detail">
              {renderItem(itemId, tab)}
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}

function TraceEventRow({
  event,
  locale,
  renderItem,
}: {
  event: TraceEvent;
  locale: ReportLocale;
  renderItem: TurnTraceProps["renderItem"];
}): ReactElement {
  const status = statusFor(event.entry, locale);
  const assertionState = useAssertionTraceRow(event.entry.anchor);
  const reveal = useTraceReveal();
  const interaction = useTraceInteraction();
  const hiddenByFilter =
    (interaction.callsCollapsed && event.toolLike) ||
    (interaction.query !== "" &&
      !`${event.entry.kind} ${event.entry.preview}`
        .toLocaleLowerCase()
        .includes(interaction.query.toLocaleLowerCase()));
  const revealed = reveal?.anchor !== undefined && reveal.anchor === event.entry.anchor;
  return (
    <article
      hidden={hiddenByFilter && !revealed}
      className={cx(
        "niceeval-trace-event-row",
        event.toolLike && "niceeval-trace-event-row--tool",
        event.entry.failed && "niceeval-trace-event-row--failed",
      )}
      id={`trace-${event.entry.anchor}`}
      data-tool-row={event.toolLike ? "true" : undefined}
      data-call-outcome={event.entry.callOutcome}
    >
      <span className="niceeval-trace-event-turn-rail" aria-hidden="true" />
      <button
        type="button"
        className="niceeval-trace-event-select"
        onClick={() => interaction.setSelected(interaction.selected === event.id ? undefined : event.id)}
        aria-pressed={interaction.selected === event.id}
        aria-expanded={interaction.selected === event.id}
        aria-label={`${event.entry.kind}: ${event.summary || text(locale, "captured event", "已捕获事件")}`}
      >
        <span className="niceeval-trace-event-kind" data-lane={event.lane}>
          {event.entry.kind}
        </span>
        <span className="niceeval-trace-event-summary">
          {event.summary || "—"}
          {assertionState === undefined ? null : (
            <small className="niceeval-trace-assertion-state" data-state={assertionState}>
              {rowStateLabel(assertionState, locale)}
            </small>
          )}
        </span>
        <span className="niceeval-trace-event-status" data-call-outcome={event.entry.callOutcome}>
          {status}
        </span>
      </button>
      {interaction.selected === event.id ? (
        <TraceEvidence event={event} locale={locale} renderItem={renderItem} />
      ) : null}
    </article>
  );
}

function TraceTurn({
  turn,
  events,
  locale,
  renderItem,
  renderRest,
}: {
  turn: ConversationTurn;
  events: readonly TraceEvent[];
  locale: ReportLocale;
} & Pick<TurnTraceProps, "renderItem" | "renderRest">): ReactElement {
  const calls = callCount(events);
  const more = turn.partial ? "+" : "";
  const failed = events.some((event) => event.entry.failed === true);
  const interaction = useTraceInteraction();
  const [collapsed, setCollapsed] = useState(false);
  const reveal = useTraceReveal();
  const revealed = reveal?.anchor !== undefined && events.some((event) => event.entry.anchor === reveal.anchor);
  const isCollapsed = (interaction.turnsCollapsed || collapsed) && !revealed;
  return (
    <section
      className={cx(
        "niceeval-trace-turn",
        turn.verdict && `niceeval-trace-turn--${turn.verdict}`,
        failed && "niceeval-trace-turn--failed-events",
      )}
      data-collapsed={isCollapsed}
    >
      <header className="niceeval-trace-turn-head niceeval-conversation-turn-head">
        <button
          type="button"
          className="niceeval-trace-turn-toggle"
          onClick={() => {
            reveal?.setAnchor(undefined);
            setCollapsed(!collapsed);
          }}
          aria-expanded={!isCollapsed}
          title={text(locale, "Collapse turn", "折叠轮次")}
        >
          <span className="niceeval-trace-turn-chevron" aria-hidden="true">
            ⌄
          </span>
          <span className="niceeval-trace-turn-label">{turn.label}</span>
          <span className="niceeval-trace-turn-facts">
            <span>
              {`${events.length}${more}`} {text(locale, "events", "事件")}
            </span>
            {calls > 0 ? (
              <span>
                {`${calls}${more}`} {text(locale, "calls", "调用")}
              </span>
            ) : null}
          </span>
          {turn.verdict ? <span className="niceeval-trace-turn-verdict">{turn.verdict}</span> : null}
        </button>
      </header>
      <div className="niceeval-trace-turn-events" hidden={isCollapsed}>
        {events.length === 0 ? (
          <p className="niceeval-trace-empty-turn">
            {text(locale, "No events captured for this turn.", "此轮没有已捕获事件。")}
          </p>
        ) : (
          events.map((event) => <TraceEventRow key={event.id} event={event} locale={locale} renderItem={renderItem} />)
        )}
        {renderRest(turn.key)}
      </div>
    </section>
  );
}

export function TurnTrace({ turns, locale, renderItem, renderRest }: TurnTraceProps): ReactElement | null {
  const [turnsCollapsed, setTurnsCollapsed] = useState(false);
  const [callsCollapsed, setCallsCollapsed] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const reveal = useTraceReveal();
  if (turns.length === 0) return null;
  const events = traceEventsOf(turns);
  const interaction = {
    turnsCollapsed,
    setTurnsCollapsed: (value: boolean) => {
      reveal?.setAnchor(undefined);
      setTurnsCollapsed(value);
    },
    callsCollapsed,
    setCallsCollapsed: (value: boolean) => {
      reveal?.setAnchor(undefined);
      setCallsCollapsed(value);
    },
    query,
    setQuery: (value: string) => {
      reveal?.setAnchor(undefined);
      setQuery(value);
    },
    selected,
    setSelected,
  };
  return (
    <TraceInteractionContext.Provider value={interaction}>
      <section
        className="niceeval-report niceeval-turn-trace"
        onKeyDown={(event) => {
          if (event.key === "Escape") setSelected(undefined);
        }}
      >
        <TraceToolbar turns={turns} events={events} locale={locale} />
        <TraceTimeline events={events} locale={locale} />
        <div className="niceeval-trace-ledger">
          {turns.map((turn, turnIndex) => (
            <TraceTurn
              key={turn.key}
              turn={turn}
              events={events.filter((event) => event.turnIndex === turnIndex)}
              locale={locale}
              renderItem={renderItem}
              renderRest={renderRest}
            />
          ))}
        </div>
      </section>
    </TraceInteractionContext.Provider>
  );
}

function focusAdjacentTab(event: KeyboardEvent<HTMLButtonElement>): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const buttons = [...(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[role=tab]") ?? [])];
  const current = buttons.indexOf(event.currentTarget);
  if (current < 0 || buttons.length === 0) return;
  event.preventDefault();
  const offset = event.key === "ArrowRight" ? 1 : -1;
  buttons[(current + offset + buttons.length) % buttons.length]?.focus();
}
