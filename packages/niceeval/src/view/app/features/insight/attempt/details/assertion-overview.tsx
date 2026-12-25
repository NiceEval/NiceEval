import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { AssertionEvidence } from "../../components/primitives/assertion-evidence.tsx";
import type { ReportLocale } from "../../components/primitives/shared.ts";
import type { AttemptPageModel } from "../model/page.ts";
import type { AssertionDecisionState, AttemptAssertionView, AttemptUnresolvedAssertion } from "./compute.ts";

export type UnresolvedAssertionRow = AttemptUnresolvedAssertion & {
  readonly label: string;
  /** Undefined until the bounded summary arrives, or when it cannot be read. */
  readonly result: AssertionDecisionState | undefined;
  readonly loading: boolean;
  readonly failure: string | undefined;
  readonly load: () => void;
};

function resultClass(result: AssertionDecisionState | undefined): string {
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

/** Names what failed before the evidence, and lists every Assertion the evidence below cannot show. */
export function AssertionOverview({
  locator,
  state,
  failed,
  unresolved,
  locale,
}: {
  readonly locale: ReportLocale;
  readonly locator: string;
  readonly state: AttemptPageModel["assertionsState"];
  readonly failed: readonly AttemptAssertionView[];
  readonly unresolved: readonly UnresolvedAssertionRow[];
}): ReactElement {
  const { t } = useTranslation();
  return (
    <>
      {state === "invalid" ? (
        <p role="alert">
          {t("attempt.assertionsInvalid")} <code>{`niceeval show ${locator} assertions`}</code>
        </p>
      ) : null}
      {failed.length === 0 ? null : (
        <section aria-label={t("attempt.failedAssertions")}>
          <h3>{t("attempt.failedAssertions")}</h3>
          <ul className="niceeval-assertion-overview">
            {failed.map((assertion) => (
              <li key={assertion.entryId}>
                <strong className={resultClass(assertion.decision.result)}>
                  {[...assertion.display.groupPath, assertion.display.name].join(" > ")}
                </strong>
                <AssertionEvidence
                  content={assertion.evidence}
                  label={assertion.display.name}
                  state={assertion.decision.result === "mismatched" ? "mismatched" : "unavailable"}
                  locale={locale}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
      {unresolved.length === 0 ? null : (
        <section aria-label={t("attempt.unresolvedAssertions")}>
          <h3>{t("attempt.unresolvedAssertions")}</h3>
          <ul className="niceeval-assertion-overview">
            {unresolved.map((row) => (
              <li key={row.entryId}>
                <strong className={resultClass(row.result)}>{row.label}</strong> ·{" "}
                {t(`attempt.assertionResult.${row.result ?? "unknown"}`)}
                <div>
                  {row.state === "unreadable"
                    ? t("attempt.unresolved.unreadable", { reason: row.reason })
                    : t(`attempt.unresolved.${row.state}`)}{" "}
                  {row.state === "paged" ? (
                    <button type="button" disabled={row.loading} onClick={row.load}>
                      {t(row.loading ? "report.loading" : "attempt.loadAssertion")}
                    </button>
                  ) : (
                    <code>{`niceeval show ${locator} ${row.entryId}`}</code>
                  )}
                </div>
                {row.failure === undefined ? null : (
                  <p role="alert">
                    {t("attempt.loadAssertionFailed", { reason: row.failure })}{" "}
                    <code>{`niceeval show ${locator} ${row.entryId} --full`}</code>
                  </p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
