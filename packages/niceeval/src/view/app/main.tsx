import { Component, StrictMode, Suspense, use, useLayoutEffect, useState, type ErrorInfo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router-dom";

import i18n from "./i18n.ts";
import { createViewRouter } from "./router.tsx";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) throw new Error("NiceEval View root is missing");

// Bootstrap is application-owned. StrictMode may replay components, but it
// cannot create a second Worker or repository.
const reactRoot = createRoot(root);
const bootstrap = createViewRouter(() => reactRoot.unmount());

// RouterProvider captures router.state with useState on mount and subscribes in
// useLayoutEffect. If a history traversal lands between render and commit during
// bootstrap, remount once so the rendered surface matches router.state.location.
function SynchronizedRouterProvider({ router }: { readonly router: Awaited<typeof bootstrap> }) {
  const renderedLocation = router.state.location;
  const [revision, setRevision] = useState(0);
  useLayoutEffect(() => {
    if (router.state.location !== renderedLocation) {
      setRevision((current) => current + 1);
    }
  }, [router, renderedLocation, revision]);
  return <RouterProvider key={revision} router={router} />;
}

function ViewRoot() {
  const router = use(bootstrap);
  return <SynchronizedRouterProvider router={router} />;
}

function ViewBootstrapFallback() {
  const isAttemptDeepLink = window.location.hash.startsWith("#/attempt/");
  return (
    <>
      <main className="niceeval-view-main">
        {isAttemptDeepLink ? <h1>NiceEval Insight</h1> : <p role="status">{i18n.t("report.loading")}</p>}
      </main>
      {isAttemptDeepLink ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="niceeval-bootstrap-attempt-title"
          className="niceeval-view-dialog"
        >
          <div className="niceeval-view-dialog-head">
            <h2 id="niceeval-bootstrap-attempt-title" className="niceeval-view-dialog-title">
              {i18n.t("attempt.title")}
            </h2>
          </div>
          <p role="status">{i18n.t("report.loadingDetails")}</p>
        </div>
      ) : null}
    </>
  );
}

class RootErrorBoundary extends Component<{ readonly children: ReactNode }, { readonly failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { readonly failed: true } {
    return { failed: true };
  }
  componentDidCatch(_error: unknown, _info: ErrorInfo): void {}
  render() {
    return this.state.failed ? (
      <main className="niceeval-view-main" role="alert">
        <h1>{i18n.t("app.failed")}</h1>
      </main>
    ) : (
      this.props.children
    );
  }
}

reactRoot.render(
  <StrictMode>
    <RootErrorBoundary>
      <Suspense fallback={<ViewBootstrapFallback />}>
        <ViewRoot />
      </Suspense>
    </RootErrorBoundary>
  </StrictMode>,
);
