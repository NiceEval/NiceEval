import { useState, type ReactElement, type ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";

/** Builds its content on first open, so closed sections request nothing. */
export function Disclosure({
  summary,
  open = false,
  className,
  children,
}: {
  readonly summary: ReactNode;
  readonly open?: boolean;
  readonly className?: string;
  readonly children: () => ReactNode;
}): ReactElement {
  const [opened, setOpened] = useState(open);
  return (
    <details
      className={className}
      open={open}
      onToggle={(event) => {
        if (event.target === event.currentTarget && event.currentTarget.open) setOpened(true);
      }}
    >
      <summary>{summary}</summary>
      {opened ? children() : null}
    </details>
  );
}

/** One request with its own loading, failure and retry; it never affects the rest of the page. */
export function Loaded<Data>({
  query,
  children,
}: {
  readonly query: Pick<UseQueryResult<Data, Error>, "data" | "error" | "isFetching" | "refetch">;
  readonly children: (data: Data) => ReactNode;
}): ReactNode {
  const { t } = useTranslation();
  if (query.data !== undefined) return children(query.data);
  if (query.error === null || query.isFetching) return <p role="status">{t("report.loadingDetails")}</p>;
  return (
    <p role="alert">
      {t("report.unableToLoadDetails")} {query.error.message}{" "}
      <button type="button" onClick={() => void query.refetch()}>
        {t("report.retry")}
      </button>
    </p>
  );
}
