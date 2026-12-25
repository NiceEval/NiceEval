import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";

import { CommandEvidenceCard } from "../../components/primitives/conversation.tsx";
import type { ReportLocale } from "../../components/primitives/shared.ts";
import { ToolEvidence } from "../../components/primitives/tool-evidence.tsx";
import { TurnTrace } from "../../components/primitives/turn-trace.tsx";
import { useInspectionQuery } from "../../data/index.ts";
import { attemptOperation } from "../../data/operations.ts";
import type { Trace } from "../model/documents.ts";
import { commandEvidence, conversationTurns, itemText, type OutlineItem } from "../model/trace.ts";
import { Disclosure, Loaded } from "../../components/section.tsx";

type Conversation = Trace["conversation"];

/** Rows come from the trace outline; one row's full text is read when it is opened. */
export function Turns({
  locator,
  conversation,
  turnIds,
  locale,
}: {
  readonly locator: string;
  readonly conversation: Conversation;
  readonly turnIds: readonly string[];
  readonly locale: ReportLocale;
}): ReactElement | null {
  // The outline fills Turns in order, so only the last one it reached and later ones can be cut.
  const reached = conversation.items.at(-1)?.turnId;
  const lastReached = conversation.turns.findIndex(({ turnId }) => turnId === reached);
  const cut = new Set(
    conversation.itemsTruncated ? conversation.turns.slice(Math.max(0, lastReached)).map(({ turnId }) => turnId) : [],
  );
  const turns = conversation.turns.filter(({ turnId }) => turnIds.includes(turnId));
  const byTurn = new Map<string, OutlineItem[]>();
  for (const item of conversation.items) byTurn.set(item.turnId, [...(byTurn.get(item.turnId) ?? []), item]);
  return (
    <TurnTrace
      turns={conversationTurns(
        turns,
        (turnId) => byTurn.get(turnId) ?? [],
        (turnId) => cut.has(turnId),
      )}
      locale={locale}
      renderItem={(itemId, view) => <Item locator={locator} itemId={itemId} view={view} locale={locale} />}
      renderRest={(turnId) =>
        cut.has(turnId) ? (
          <RestOfTurn
            locator={locator}
            turn={turns.find((turn) => turn.turnId === turnId)!}
            shown={byTurn.get(turnId)?.length ?? 0}
            locale={locale}
          />
        ) : null
      }
    />
  );
}

function RestOfTurn({
  locator,
  turn,
  shown,
  locale,
}: {
  readonly locator: string;
  readonly turn: Conversation["turns"][number];
  readonly shown: number;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <Disclosure summary={t("attempt.remainingEvents")}>
      {() => <LoadedRest locator={locator} turn={turn} shown={shown} locale={locale} />}
    </Disclosure>
  );
}

function LoadedRest({ locator, turn, shown, locale }: Parameters<typeof RestOfTurn>[0]): ReactElement {
  const query = useInspectionQuery(
    attemptOperation("attempt.trace.detail", locator, { selector: { kind: "turn", turnId: turn.turnId } }),
  );
  return (
    <Loaded query={query}>
      {({ detail }) =>
        detail.kind === "turn" ? (
          <TurnTrace
            turns={conversationTurns(
              [turn],
              () => detail.items.slice(shown),
              () => false,
            )}
            locale={locale}
            renderItem={(itemId, view) => <Item locator={locator} itemId={itemId} view={view} locale={locale} />}
            renderRest={() => null}
          />
        ) : null
      }
    </Loaded>
  );
}

function Item({
  locator,
  itemId,
  view,
  locale,
}: {
  readonly locator: string;
  readonly itemId: string;
  readonly view: "preview" | "raw";
  readonly locale: ReportLocale;
}): ReactElement {
  const query = useInspectionQuery(
    attemptOperation("attempt.trace.detail", locator, { selector: { kind: "item", itemId } }),
  );
  return (
    <Loaded query={query}>
      {({ detail }) => {
        if (detail.kind !== "item") return null;
        const { item } = detail;
        if (view === "raw") return <pre className="niceeval-trace-evidence-raw">{JSON.stringify(item, null, 2)}</pre>;
        if (item.kind === "tool-call")
          return <ToolEvidence content={{ phase: "started", inputSummary: item.input }} locale={locale} />;
        if (item.kind === "tool-result")
          return (
            <ToolEvidence
              content={{ phase: "finished", outputSummary: item.output, outcome: item.outcome }}
              locale={locale}
            />
          );
        return <div className="niceeval-report niceeval-text">{itemText(item)}</div>;
      }}
    </Loaded>
  );
}

const COMMAND_PAGE = 20;

export function Commands({ locator, trace }: { readonly locator: string; readonly trace: Trace }): ReactElement | null {
  const { t } = useTranslation();
  const { commandIds, omittedCommandIdCount } = trace.identityIndex;
  if (commandIds.length === 0) return null;
  return (
    <section className="niceeval-report niceeval-command-evidence">
      <Disclosure
        className="niceeval-command-evidence-region"
        summary={`${t("attempt.commands")} · ${commandIds.length + omittedCommandIdCount}`}
      >
        {() => <CommandPage locator={locator} commandIds={commandIds} omitted={omittedCommandIdCount} />}
      </Disclosure>
    </section>
  );
}

function CommandPage({
  locator,
  commandIds,
  omitted,
}: {
  readonly locator: string;
  readonly commandIds: readonly string[];
  readonly omitted: number;
}): ReactElement {
  const { t } = useTranslation();
  const [shown, setShown] = useState(COMMAND_PAGE);
  return (
    <div className="niceeval-command-evidence-cards">
      {commandIds.slice(0, shown).map((commandId) => (
        <Command key={commandId} locator={locator} commandId={commandId} />
      ))}
      {shown < commandIds.length ? (
        <button type="button" onClick={() => setShown(shown + COMMAND_PAGE)}>
          {t("attempt.moreCommands", { count: commandIds.length - shown })}
        </button>
      ) : omitted > 0 ? (
        <p>
          {t("attempt.commandsOmitted", { count: omitted })} <code>{`niceeval show ${locator} execution`}</code>
        </p>
      ) : null}
    </div>
  );
}

function Command({ locator, commandId }: { readonly locator: string; readonly commandId: string }): ReactElement {
  const query = useInspectionQuery(
    attemptOperation("attempt.trace.detail", locator, { selector: { kind: "command", commandId } }),
  );
  return (
    <Loaded query={query}>
      {({ detail }) => (detail.kind === "command" ? <CommandEvidenceCard command={commandEvidence(detail)} /> : null)}
    </Loaded>
  );
}
