import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useInspectionQuery } from "../../data/index.ts";
import { attemptOperation } from "../../data/operations.ts";
import { Loaded } from "../../components/section.tsx";
import { attemptHref } from "../../../../../attempt-route.ts";

export function AttemptFileChanges({
  locator,
  selectedId,
}: {
  readonly locator: string;
  readonly selectedId: string | undefined;
}): ReactElement | null {
  const { t } = useTranslation();
  const [changeId, setChangeId] = useState(selectedId);
  const [continuation, setContinuation] = useState<string>();
  const query = useInspectionQuery(
    attemptOperation("attempt.diff", locator, {
      ...(changeId === undefined ? {} : { changeId }),
      ...(continuation === undefined ? {} : { continuation }),
    }),
  );
  if (query.data === undefined) return <Loaded query={query}>{() => null}</Loaded>;
  const diff = query.data.diff;
  if (diff.state === "not-recorded") return null;
  if (diff.state === "not-archived") return <p>{t("attempt.sectionState.not-archived")}</p>;
  if (diff.state === "invalid") return <p role="alert">{t("fileChanges.unavailable")}</p>;
  const detail = diff.detail;
  function selectChange(nextChangeId: string | undefined) {
    setChangeId(nextChangeId);
    setContinuation(undefined);
  }
  return (
    <section aria-label={t("attempt.fileChanges")}>
      {diff.state === "partial" ? <p>{t("fileChanges.partial")}</p> : null}
      {detail === undefined ? (
        diff.windows.map((window) => (
          <div key={window.windowId}>
            <h4>{window.windowId}</h4>
            <ul>
              {window.changes.map((change) => (
                <li key={change.changeId}>
                  <button onClick={() => selectChange(change.changeId)}>{change.path}</button>
                </li>
              ))}
            </ul>
          </div>
        ))
      ) : (
        <>
          <button onClick={() => selectChange(undefined)}>{t("attempt.fileChanges")}</button>
          <h4>{detail.path}</h4>
          {detail.hunks.state === "available" ? <pre>{detail.hunks.text}</pre> : <p>{t("fileChanges.unavailable")}</p>}
          {(["before", "after"] as const).map((side) => {
            const revision = detail[side];
            return (
              <details key={side}>
                <summary>{t(side === "before" ? "fileChanges.before" : "fileChanges.after")}</summary>
                {revision.state === "available" ? (
                  <pre>{revision.text}</pre>
                ) : (
                  <p>{t(`fileChanges.${revision.state}`)}</p>
                )}
                {revision.state === "available" && revision.omittedBytes > 0 ? (
                  <p>{t("fileChanges.remainingBytes", { count: revision.omittedBytes })}</p>
                ) : null}
              </details>
            );
          })}
          {detail.hunks.omittedBytes > 0 ? (
            <p>{t("fileChanges.remainingBytes", { count: detail.hunks.omittedBytes })}</p>
          ) : null}
        </>
      )}
      {diff.omittedChangeCount > 0 ? (
        <p>{t("fileChanges.remainingChanges", { count: diff.omittedChangeCount })}</p>
      ) : null}
      {diff.omittedWindowCount > 0 ? (
        <p>{t("fileChanges.remainingWindows", { count: diff.omittedWindowCount })}</p>
      ) : null}
      {continuation === undefined ? null : (
        <button onClick={() => setContinuation(undefined)}>{t("fileChanges.firstPage")}</button>
      )}
      {diff.continuation === undefined ? null : (
        <button onClick={() => setContinuation(diff.continuation)}>{t("fileChanges.nextPage")}</button>
      )}
    </section>
  );
}

export function Artifacts({
  locator,
  selectedId,
}: {
  readonly locator: string;
  readonly selectedId: string | undefined;
}): ReactElement {
  const { t } = useTranslation();
  const [offset, setOffset] = useState(0);
  const query = useInspectionQuery(
    selectedId === undefined
      ? attemptOperation("attempt.artifacts", locator, { offset })
      : attemptOperation("attempt.artifact", locator, { artifactId: selectedId, offset }),
  );
  if (query.data === undefined) return <Loaded query={query}>{() => null}</Loaded>;
  if (query.data.operation === "attempt.artifact") {
    const value = query.data.artifact;
    if (value.state !== "available") return <p>{value.state}</p>;
    const bytes = Uint8Array.from(atob(value.base64), (c) => c.charCodeAt(0));
    return (
      <section>
        <h3>{value.name}</h3>
        <p>
          {value.mediaType} · {value.byteLength} bytes
        </p>
        <pre>{new TextDecoder().decode(bytes)}</pre>
        {value.nextOffset === null ? null : (
          <button onClick={() => setOffset(value.nextOffset!)}>{t("executionTrace.nextBytes")}</button>
        )}
      </section>
    );
  }
  const value = query.data.artifacts;
  return (
    <section>
      <h3>Artifacts</h3>
      {value.state !== "available" ? (
        <p>{value.state === "not-archived" ? t("attempt.sectionState.not-archived") : value.state}</p>
      ) : (
        <>
          <ul>
            {value.value.artifacts.map((item) => (
              <li key={item.artifactId}>
                <a href={attemptHref(locator, { aspect: "artifacts", id: item.artifactId })}>
                  {item.label} · {item.mediaType} · {item.byteLength} bytes
                </a>
              </li>
            ))}
          </ul>
          {value.collection.nextOffset === null ? null : (
            <button onClick={() => setOffset(value.collection.nextOffset!)}>{t("executionTrace.nextPage")}</button>
          )}
        </>
      )}
    </section>
  );
}
