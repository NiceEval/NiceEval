import { showCommand } from "@niceeval/inspection/addressing.ts";
import { useState, type ReactElement, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";

import { AssertionEvidence, FactValue } from "../../components/primitives/assertion-evidence.tsx";
import { formatPoints, type ReportLocale } from "../../components/primitives/shared.ts";
import { revealSourceLine } from "../../components/primitives/source-view.tsx";
import { useCurrentGeneration, useInspectionQuery } from "../../data/index.ts";
import { attemptOperation } from "../../data/operations.ts";
import { assertionEvidence } from "../model/assertion-evidence.ts";
import { pagedAssertion, readPagedAssertion } from "../model/assertion-pages.ts";
import {
  checkedInput,
  type ArchivedConclusion,
  type AssertionResult,
  type AssertionRow,
  type AssertionRows,
} from "../model/assertions.ts";
import { fullAssertion, type FullAssertion } from "../model/documents.ts";
import type { SourcePosition } from "../model/sources.ts";
import { Disclosure, Loaded } from "../../components/section.tsx";

/** Failures shown open with the page; the rest open on request, so many failures cost few requests. */
const OPEN_FAILURES = 3;

function resultClass(result: AssertionResult): string {
  switch (result) {
    case "matched":
      return "niceeval-verdict-passed";
    case "mismatched":
      return "niceeval-verdict-failed";
    case "errored":
      return "niceeval-verdict-errored";
    default:
      return "niceeval-verdict-unreadable";
  }
}

export function Assertions({
  locator,
  recorded,
  rows,
  positions,
  selectedId,
  locale,
}: {
  readonly locator: string;
  readonly recorded: "available" | "not-recorded" | "not-archived" | "invalid";
  readonly rows: AssertionRows;
  readonly positions: ReadonlyMap<string, SourcePosition>;
  readonly selectedId: string | undefined;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  if (recorded === "invalid")
    return (
      <p role="alert">
        {t("attempt.assertionsInvalid")} <code>{showCommand({ locator, aspect: "assertions" })}</code>
      </p>
    );
  const selected = [...rows.attention, ...rows.settled].filter((row) => row.entryId === selectedId);
  const title = (row: AssertionRow) => <AssertionTitle row={row} />;
  if (selected.length > 0)
    return (
      <section aria-label={t("attempt.assertions")} className="niceeval-assertion-list">
        {selected.map((row) => (
          <div key={row.entryId}>
            {title(row)}
            <AssertionFacts locator={locator} row={row} position={positions.get(row.entryId)} locale={locale} />
            <AssertionDetail locator={locator} row={row} locale={locale} loadPages />
          </div>
        ))}
      </section>
    );
  return (
    <>
      {rows.attention.length === 0 ? null : (
        <section aria-label={t("attempt.failedAssertions")} className="niceeval-assertion-list">
          <h3>
            {t("attempt.failedAssertions")} · {rows.attention.length}
          </h3>
          {rows.attention.map((row, index) => (
            <Disclosure key={row.entryId} open={index < OPEN_FAILURES} summary={title(row)}>
              {() => (
                <>
                  <AssertionFacts locator={locator} row={row} position={positions.get(row.entryId)} locale={locale} />
                  <Disclosure summary={t("attempt.fullEvidence")}>
                    {() => <AssertionDetail locator={locator} row={row} locale={locale} />}
                  </Disclosure>
                </>
              )}
            </Disclosure>
          ))}
        </section>
      )}
      {rows.unread.length === 0 ? null : (
        <section aria-label={t("attempt.unresolvedAssertions")} className="niceeval-assertion-list">
          <h3>{t("attempt.unresolvedAssertions")}</h3>
          {rows.unread.every((row) => row.conclusion !== undefined) ? (
            <p>{t("attempt.unresolved.not-archived")}</p>
          ) : null}
          <ul>
            {rows.unread.map((row) => (
              <li key={row.entryId}>
                {row.conclusion === undefined ? (
                  <>
                    <strong>{row.name}</strong> · {t(`attempt.unresolved.${row.state}`, { reason: row.reason })}{" "}
                    <code>{showCommand({ locator, id: row.entryId })}</code>
                  </>
                ) : (
                  <ArchivedAssertion name={row.name} conclusion={row.conclusion} locale={locale} />
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {rows.settled.length === 0 ? null : (
        <Disclosure
          className="niceeval-assertion-list"
          summary={`${t("attempt.settledAssertions")} · ${rows.settled.length}`}
        >
          {() =>
            rows.settled.map((row) => (
              <Disclosure key={row.entryId} summary={title(row)}>
                {() => <AssertionDetail locator={locator} row={row} locale={locale} />}
              </Disclosure>
            ))
          }
        </Disclosure>
      )}
    </>
  );
}

function ArchivedAssertion({
  name,
  conclusion: { result, gate, points, measurement },
  locale,
}: {
  readonly name: string;
  readonly conclusion: ArchivedConclusion;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  const facts = [
    t(`attempt.gradedResult.${result}`),
    ...(gate ? [t("attempt.gate")] : []),
    ...(points === undefined ? [] : [formatPoints(points, locale)]),
    ...(measurement === undefined ? [] : [t("attempt.measured", { value: measurement.toLocaleString(locale) })]),
  ];
  return (
    <>
      <strong>{name}</strong> · {facts.join(" · ")}
    </>
  );
}

/** One line can hold many Assertions, for example in a loop; those load one by one. */
export function LineAssertions({
  locator,
  rows,
  locale,
}: {
  readonly locator: string;
  readonly rows: readonly AssertionRow[];
  readonly locale: ReportLocale;
}): ReactElement {
  return (
    <>
      {rows.map((row) =>
        rows.length === 1 ? (
          <AssertionDetail key={row.entryId} locator={locator} row={row} locale={locale} />
        ) : (
          <Disclosure key={row.entryId} summary={<AssertionTitle row={row} />}>
            {() => <AssertionDetail locator={locator} row={row} locale={locale} />}
          </Disclosure>
        ),
      )}
    </>
  );
}

function AssertionTitle({ row }: { readonly row: AssertionRow }): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      <strong className={resultClass(row.result)}>{[...row.groupPath, row.name].join(" > ")}</strong> ·{" "}
      {t(`attempt.assertionResult.${row.result}`)}
      {row.score === undefined ? "" : ` · ${row.score.earned ?? "—"}/${row.score.points}`}
    </>
  );
}

function AssertionFacts({
  locator,
  row,
  position,
  locale,
}: {
  readonly locator: string;
  readonly row: AssertionRow;
  readonly position: SourcePosition | undefined;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  const facts: (readonly [string, ReactNode])[] = [
    ...(row.expected === undefined
      ? []
      : [[t("attempt.expected"), <FactValue value={row.expected} locale={locale} />] as const]),
    [
      t("attempt.actual"),
      row.actual === undefined ? (
        <CheckedInput locator={locator} entryId={row.entryId} locale={locale} />
      ) : (
        <FactValue value={row.actual} locale={locale} />
      ),
    ],
    ...(row.reason === undefined ? [] : [[t("attempt.reason"), row.reason] as const]),
    ...(position === undefined
      ? []
      : [
          [
            t("attempt.position"),
            <button type="button" onClick={() => revealSourceLine(position.sourceItemId, position.line)}>
              {position.path}:{position.line}
            </button>,
          ] as const,
        ]),
  ];
  return (
    <dl className="niceeval-assertion-facts">
      {facts.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Reads one Assertion in full; a detail split into pages waits until the reader asks for it. */
function FullDetail({
  locator,
  entryId,
  loadPages = false,
  children,
}: {
  readonly locator: string;
  readonly entryId: string;
  readonly loadPages?: boolean;
  readonly children: (assertion: FullAssertion | undefined) => ReactNode;
}): ReactElement {
  const { t } = useTranslation();
  const generation = useCurrentGeneration();
  const query = useInspectionQuery(attemptOperation("attempt.assertion.detail", locator, { entryId }));
  const [requested, setRequested] = useState(loadPages);
  const paged = query.data !== undefined && pagedAssertion(query.data) !== undefined ? query.data : undefined;
  const pages = useQuery({
    queryKey: ["insight-paged-assertion", generation.identity, locator, entryId] as const,
    queryFn: () =>
      readPagedAssertion(paged!, (continuation) =>
        generation.inspectRepository(
          attemptOperation("attempt.assertion.detail", locator, { entryId, projection: "full", continuation }),
        ),
      ),
    enabled: requested && paged !== undefined,
    retry: false,
  });
  if (paged !== undefined && !requested && pages.data === undefined)
    return (
      <p>
        {t("attempt.detailPaged")}{" "}
        <button type="button" onClick={() => setRequested(true)}>
          {t("attempt.loadAssertion")}
        </button>
      </p>
    );
  return (
    <Loaded query={paged === undefined ? query : pages}>
      {(document) => children(fullAssertion(document.assertion))}
    </Loaded>
  );
}

/** Text matchers retain what they expected but not what they read, so the value comes from the detail. */
function CheckedInput({
  locator,
  entryId,
  locale,
}: {
  readonly locator: string;
  readonly entryId: string;
  readonly locale: ReportLocale;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <FullDetail locator={locator} entryId={entryId}>
      {(assertion) => {
        const input = assertion === undefined ? undefined : checkedInput(assertion);
        return input === undefined || input.kind === "unavailable" ? (
          t("usage.notRecorded")
        ) : (
          <FactValue value={input} locale={locale} />
        );
      }}
    </FullDetail>
  );
}

function AssertionDetail({
  locator,
  row,
  locale,
  loadPages = false,
}: {
  readonly locator: string;
  readonly row: AssertionRow;
  readonly locale: ReportLocale;
  readonly loadPages?: boolean;
}): ReactElement {
  const { t } = useTranslation();
  const generation = useCurrentGeneration();
  return (
    <FullDetail locator={locator} entryId={row.entryId} loadPages={loadPages}>
      {(assertion) =>
        assertion === undefined ? (
          <p>{t("attempt.unresolved.not-recorded")}</p>
        ) : (
          <AssertionEvidence
            content={assertionEvidence(assertion, locator, generation.identity)}
            label={row.name}
            state={row.result === "matched" || row.result === "mismatched" ? row.result : "unavailable"}
            locale={locale}
          />
        )
      }
    </FullDetail>
  );
}
