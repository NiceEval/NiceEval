import { showCommand } from "@niceeval/inspection/addressing.ts";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";

import { formatNumericUnit } from "../../../../../../assertions/quantity.ts";
import { Col } from "../../components/primitives/index.tsx";
import type { ReportLocale } from "../../components/primitives/shared.ts";
import { SourceView } from "../../components/primitives/source-view.tsx";
import { Waterfall } from "../../components/primitives/waterfall.tsx";
import { useInspectionQuery } from "../../data/index.ts";
import { attemptOperation } from "../../data/operations.ts";
import { assertionRows } from "../model/assertions.ts";
import type { Attempt, Sources, Trace } from "../model/documents.ts";
import { attemptSources, type AttemptSources } from "../model/sources.ts";
import { timingWaterfall } from "../model/trace.ts";
import { Assertions, LineAssertions } from "./assertions.tsx";
import { Commands, Turns } from "./conversation.tsx";
import { ExecutionTrace } from "./execution-trace.tsx";
import { Artifacts, AttemptFileChanges } from "./files.tsx";
import { Disclosure, Loaded } from "../../components/section.tsx";
import { ArchivedParts, AttemptSummary, Gradings, RecordingDetails } from "./summary.tsx";
import { AttemptUsage, ExternalUsage } from "./usage.tsx";

const NO_POSITIONS: AttemptSources["positions"] = new Map();
const NO_TURNS: ReadonlySet<string> = new Set();

/**
 * Failures come first, then the evidence behind them.
 * Each section owns its request, so one unreadable section leaves the others usable.
 */
export function AttemptDetails({
  attempt,
  locale,
  aspect,
  selectedId,
}: {
  readonly attempt: Attempt;
  readonly locale: ReportLocale;
  readonly aspect: string | undefined;
  readonly selectedId: string | undefined;
}): ReactElement {
  const { locator } = attempt;
  const shows = (...aspects: readonly string[]) => aspect === undefined || aspects.includes(aspect);
  return (
    <Col className={undefined}>
      <AttemptSummary attempt={attempt} locale={locale} />
      <ArchivedParts attempt={attempt} />
      <Gradings attempt={attempt} locale={locale} />
      <VerdictCauses attempt={attempt} />
      <Diagnostics attempt={attempt} />
      {shows("assertions", "source") ? (
        <AssertionsAndSource
          attempt={attempt}
          showSource={shows("source")}
          selectedId={aspect === "assertions" ? selectedId : undefined}
          locale={locale}
        />
      ) : null}
      {aspect === undefined ? <Notes attempt={attempt} /> : null}
      {shows("execution") ? (
        <Execution
          attempt={attempt}
          showConversation={aspect === "execution"}
          selectedId={aspect === "execution" ? selectedId : undefined}
          locale={locale}
        />
      ) : null}
      {shows("timing") ? <Timeline locator={locator} locale={locale} /> : null}
      {shows("usage") ? <UsageSection locator={locator} /> : null}
      {aspect === "diff" ||
      (aspect === undefined && !["not-recorded", "not-archived"].includes(attempt.sections.diff.state)) ? (
        <FileChanges
          locator={locator}
          selectedId={aspect === "diff" ? selectedId : undefined}
          open={aspect === "diff"}
        />
      ) : null}
      {aspect === "artifacts" ? <Artifacts locator={locator} selectedId={selectedId} /> : null}
      <RecordingDetails attempt={attempt} />
    </Col>
  );
}

function VerdictCauses({ attempt }: { readonly attempt: Attempt }): ReactElement | null {
  const { t } = useTranslation();
  const causes = attempt.verdictCauses;
  if (causes === undefined) return null;
  return (
    <section aria-label={t("attempt.verdictCauses")}>
      <h3>{t("attempt.verdictCauses")}</h3>
      {causes.groups.map((group) => (
        <p key={JSON.stringify([group.result, group.reason, group.failureDetail])}>
          {t("attempt.erroredBecause", {
            count: group.count,
            result: group.result,
            detail: group.failureDetail ?? group.reason ?? "—",
          })}
        </p>
      ))}
      {causes.items[0] === undefined ? null : (
        <p>
          <code>{showCommand({ locator: attempt.locator, id: causes.items[0].entryId }, { full: true })}</code>
        </p>
      )}
      {causes.hasMore || causes.omittedGroupCount > 0 ? (
        <p>
          {t("attempt.causesPreview", {
            shown: causes.items.length,
            total: causes.total,
            groups: causes.omittedGroupCount,
          })}
        </p>
      ) : null}
    </section>
  );
}

function Diagnostics({ attempt }: { readonly attempt: Attempt }): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      {(["execution-error", "advisory"] as const).map((kind) => {
        const items = attempt.diagnostics.items.filter((item) => item.kind === kind);
        if (items.length === 0) return null;
        const title = t(kind === "advisory" ? "attempt.advisories" : "attempt.failureDiagnostics");
        return (
          <section key={kind} aria-label={title}>
            <h3>{title}</h3>
            {items.map((item) => (
              <p key={item.evidenceId}>
                {item.phase} · {item.code} · {item.summary}
              </p>
            ))}
          </section>
        );
      })}
    </>
  );
}

function AssertionsAndSource({
  attempt,
  showSource,
  selectedId,
  locale,
}: {
  readonly attempt: Attempt;
  readonly showSource: boolean;
  readonly selectedId: string | undefined;
  readonly locale: ReportLocale;
}): ReactElement {
  const { locator } = attempt;
  const assertions = useInspectionQuery(attemptOperation("attempt.assertions", locator, { projection: "compact" }));
  const sources = useInspectionQuery(attemptOperation("attempt.sources", locator));
  const trace = useInspectionQuery(attemptOperation("attempt.trace", locator));
  const labels = new Map(
    attempt.assertions.entries.map(({ entryId, title, display }) => [
      entryId,
      [...display.groupPath, title].join(" > "),
    ]),
  );
  const rows = assertionRows(assertions.data?.assertions ?? [], labels);
  const project = (document: Sources, turns: Trace["conversation"]["turns"]) =>
    attemptSources(document, turns, rows, attempt.core.evalId);
  // Turns only add marks to the source, so their failure must not hide it.
  const projected =
    sources.data === undefined ? undefined : project(sources.data.sources, trace.data?.trace.conversation.turns ?? []);
  return (
    <>
      <Loaded query={assertions}>
        {() => (
          <Assertions
            locator={locator}
            recorded={attempt.assertions.state}
            rows={rows}
            positions={showSource ? (projected?.positions ?? NO_POSITIONS) : NO_POSITIONS}
            selectedId={selectedId}
            locale={locale}
          />
        )}
      </Loaded>
      {showSource ? (
        <Loaded query={sources}>
          {() =>
            projected === undefined ? null : (
              <Source attempt={attempt} sources={projected} trace={trace.data?.trace} locale={locale} />
            )
          }
        </Loaded>
      ) : null}
      {showSource && trace.data !== undefined && !sources.isPending ? (
        <Conversation
          locator={locator}
          conversation={trace.data.trace.conversation}
          shownTurnIds={projected?.shownTurnIds ?? NO_TURNS}
          locale={locale}
        />
      ) : null}
    </>
  );
}

function Source({
  attempt,
  sources,
  trace,
  locale,
}: {
  readonly attempt: Attempt;
  readonly sources: AttemptSources;
  readonly trace: Trace | undefined;
  readonly locale: ReportLocale;
}): ReactElement | null {
  const { t } = useTranslation();
  const { locator } = attempt;
  if (sources.used.length === 0) return null;
  const others = sources.otherPaths.length + sources.omitted;
  return (
    <section aria-label={t("attempt.sources")}>
      <SourceView
        files={sources.used}
        renderOmitted={() => <p>{t("attempt.sourceTooLarge")}</p>}
        renderDetail={(line, opened) => (
          <>
            {opened ? <LineAssertions locator={locator} rows={line.assertions} locale={locale} /> : null}
            {trace === undefined || line.turnIds.length === 0 ? null : (
              <Turns locator={locator} conversation={trace.conversation} turnIds={line.turnIds} locale={locale} />
            )}
          </>
        )}
      />
      {others === 0 ? null : (
        <details>
          <summary>{t("attempt.otherSources", { count: others })}</summary>
          <ul>
            {sources.otherPaths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Notes({ attempt }: { readonly attempt: Attempt }): ReactElement | null {
  const { t } = useTranslation();
  if (attempt.notes.length === 0) return null;
  const noteText = (note: Attempt["notes"][number]) => {
    if (note.value === null) return t("cell.metricUnavailable");
    return typeof note.value === "number" ? formatNumericUnit(note.value, note.unit) : JSON.stringify(note.value);
  };
  return (
    <section aria-label={t("attempt.notes")}>
      <h3>{t("attempt.notes")}</h3>
      <dl>
        {attempt.notes.map((note) => (
          <div key={note.sequence}>
            <dt>{note.label}</dt>
            <dd style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{noteText(note)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Conversation({
  locator,
  conversation,
  shownTurnIds,
  locale,
}: {
  readonly locator: string;
  readonly conversation: Trace["conversation"];
  readonly shownTurnIds: ReadonlySet<string>;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  const turnIds = conversation.turns.map(({ turnId }) => turnId).filter((turnId) => !shownTurnIds.has(turnId));
  return (
    <>
      {conversation.turnsTruncated ? (
        <p>{t("attempt.turnsOmitted", { count: conversation.omittedTurnCount })}</p>
      ) : null}
      {turnIds.length === 0 ? null : (
        <Disclosure summary={`${t("attempt.conversation")} · ${turnIds.length}`}>
          {() => <Turns locator={locator} conversation={conversation} turnIds={turnIds} locale={locale} />}
        </Disclosure>
      )}
    </>
  );
}

function Execution({
  attempt,
  showConversation,
  selectedId,
  locale,
}: {
  readonly attempt: Attempt;
  readonly showConversation: boolean;
  readonly selectedId: string | undefined;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  const { locator } = attempt;
  const trace = useInspectionQuery(attemptOperation("attempt.trace", locator));
  return (
    <Loaded query={trace}>
      {({ trace: value }) => {
        const { conversation, execution } = value;
        // Conversation turns are also projected as events, so events open first only when they stand alone.
        const hasExecution =
          execution.events.length > 0 ||
          (attempt.source !== "archive" && !["not-recorded", "not-archived"].includes(execution.state));
        const standalone = conversation.turns.length === 0;
        return (
          <>
            {showConversation ? (
              <Conversation locator={locator} conversation={conversation} shownTurnIds={NO_TURNS} locale={locale} />
            ) : null}
            <Commands locator={locator} trace={value} />
            {hasExecution || selectedId !== undefined ? (
              <Disclosure
                summary={t("executionTrace.title")}
                open={(standalone && execution.events.length > 0) || selectedId !== undefined}
              >
                {() => <ExecutionTrace key={locator} locator={locator} initial={execution} selectedId={selectedId} />}
              </Disclosure>
            ) : null}
          </>
        );
      }}
    </Loaded>
  );
}

function Timeline({ locator, locale }: { readonly locator: string; readonly locale: ReportLocale }): ReactElement {
  const timing = useInspectionQuery(attemptOperation("attempt.timing", locator));
  return (
    <Loaded query={timing}>
      {({ timing: value }) => (
        <Waterfall
          nodes={timingWaterfall(value, locator)}
          title={{ en: "Execution timeline", "zh-CN": "执行时间轴" }}
          locale={locale}
          className=""
        />
      )}
    </Loaded>
  );
}

function UsageSection({ locator }: { readonly locator: string }): ReactElement {
  const usage = useInspectionQuery(attemptOperation("attempt.usage", locator));
  const trace = useInspectionQuery(attemptOperation("attempt.trace", locator));
  return (
    <Loaded query={usage}>
      {({ usage: value }) => (
        <>
          <ExternalUsage usage={value} />
          {trace.data === undefined ? null : <AttemptUsage usage={value} trace={trace.data.trace} />}
        </>
      )}
    </Loaded>
  );
}

function FileChanges({
  locator,
  selectedId,
  open,
}: {
  readonly locator: string;
  readonly selectedId: string | undefined;
  readonly open: boolean;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <Disclosure key={`${locator}:${selectedId ?? ""}`} summary={t("attempt.fileChanges")} open={open}>
      {() => <AttemptFileChanges locator={locator} selectedId={selectedId} />}
    </Disclosure>
  );
}
