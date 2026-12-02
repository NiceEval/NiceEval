"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";

export default function GlobalError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);
  return (
    <html lang="en">
      <body style={{ colorScheme: "dark", background: "Canvas", color: "CanvasText", fontFamily: "system-ui" }}>
        <title>Something went wrong | NiceEval</title>
        <main style={{ maxWidth: "72rem", margin: "0 auto", padding: "6rem 1rem" }}>
          <h1>Something went wrong</h1>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "1rem" }}>
            <button type="button" onClick={retry}>
              Try again
            </button>
            <a href="/">Home</a>
            <a href="/zh" hrefLang="zh" lang="zh">
              中文首页
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
