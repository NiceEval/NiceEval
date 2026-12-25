import { describe, expect, test } from "vitest";
import {
  resolveSurfacePlan,
  shouldNavigateBackToCloseDialog,
  viewManifest,
} from "../../packages/niceeval/src/view/app/features/insight/shell/manifest.ts";

describe("View opening route", () => {
  const catalog = {
    experiments: ["alpha", "beta"],
    runExperiments: [{ runId: "run-a", experimentId: "alpha", displayName: "alpha" }],
    attemptExperiments: [{ locator: "@A1", experimentId: "alpha" }],
  };

  // @feature docs/feature/insight/README.md#first-party-review
  test("opens on the group with failures unless a Run was requested", () => {
    expect(viewManifest(catalog).defaultRoute).toBe("/group/singleton/alpha");
    expect(viewManifest(catalog, [], ["beta"]).defaultRoute).toBe("/group/singleton/beta");
    expect(viewManifest(catalog, ["run-a"], ["beta"]).defaultRoute).toBe("/group/singleton/alpha");
  });

  // @feature docs/feature/insight/README.md#first-party-review
  test("an Attempt opened by address keeps its own results behind it", () => {
    const plan = resolveSurfacePlan(viewManifest(catalog, [], ["beta"]), { pathname: "/attempt/A1", search: "" });
    expect(plan.background.location.pathname).toBe("/group/singleton/alpha");
    expect(plan.foreground?.close).toEqual({ kind: "replace", route: "/group/singleton/alpha" });
  });
});

describe("View dialog close navigation safety", () => {
  const manifest = viewManifest({
    experiments: ["pilot"],
    runExperiments: [{ runId: "run-1", experimentId: "pilot", displayName: "pilot" }],
    attemptExperiments: [{ locator: "@A1", experimentId: "pilot" }],
  });

  test("resolveSurfacePlan retains the background fallbackRoute on history-backed dialogs", () => {
    const plan = resolveSurfacePlan(manifest, {
      pathname: "/run/run-1",
      search: "",
      state: { background: { pathname: "/group/singleton/pilot", search: "" } },
    });
    expect(plan.foreground?.close).toEqual({
      kind: "history",
      fallbackRoute: "/group/singleton/pilot",
    });
  });

  test("never navigates back when the browser already moved off the dialog route or has no same-origin back entry", () => {
    const dialogLocation = { pathname: "/run/run-1", search: "" };

    // Counterexample from Bombadil browser-4.bin (State 382 -> 383):
    // Browser hash is already back on #/group/singleton/pilot with canGoBack=false
    // (about:blank is behind it in session history).
    expect(
      shouldNavigateBackToCloseDialog(dialogLocation, {
        origin: "http://127.0.0.1:35869",
        hash: "#/group/singleton/pilot",
        historyState: { idx: 0 },
        navigation: {
          canGoBack: false,
          currentEntry: { index: 0 },
          entries: () => [{ url: "http://127.0.0.1:35869/#/group/singleton/pilot" }],
        },
      }),
    ).toBe(false);

    // Duplicated tab on a dialog route: history.state carries background, but canGoBack is false.
    expect(
      shouldNavigateBackToCloseDialog(dialogLocation, {
        origin: "http://127.0.0.1:35869",
        hash: "#/run/run-1",
        historyState: { idx: 0, usr: { background: { pathname: "/group/singleton/pilot", search: "" } } },
        navigation: {
          canGoBack: false,
          currentEntry: { index: 0 },
          entries: () => [{ url: "http://127.0.0.1:35869/#/run/run-1" }],
        },
      }),
    ).toBe(false);

    // Previous entry is cross-origin or null.
    expect(
      shouldNavigateBackToCloseDialog(dialogLocation, {
        origin: "http://127.0.0.1:35869",
        hash: "#/run/run-1",
        historyState: { idx: 1 },
        navigation: {
          canGoBack: true,
          currentEntry: { index: 1 },
          entries: () => [{ url: "about:blank" }, { url: "http://127.0.0.1:35869/#/run/run-1" }],
        },
      }),
    ).toBe(false);
  });

  test("navigates back when still on the dialog route with a same-origin previous View entry", () => {
    expect(
      shouldNavigateBackToCloseDialog(
        { pathname: "/run/run-1", search: "" },
        {
          origin: "http://127.0.0.1:35869",
          hash: "#/run/run-1",
          historyState: { idx: 1 },
          navigation: {
            canGoBack: true,
            currentEntry: { index: 1 },
            entries: () => [
              { url: "http://127.0.0.1:35869/#/group/singleton/pilot" },
              { url: "http://127.0.0.1:35869/#/run/run-1" },
            ],
          },
        },
      ),
    ).toBe(true);

    // Stacked dialog (Attempt opened from Run dialog): going back returns to Run dialog.
    expect(
      shouldNavigateBackToCloseDialog(
        { pathname: "/attempt/A1", search: "" },
        {
          origin: "http://127.0.0.1:35869",
          hash: "#/attempt/A1",
          historyState: { idx: 2 },
          navigation: {
            canGoBack: true,
            currentEntry: { index: 2 },
            entries: () => [
              { url: "http://127.0.0.1:35869/#/group/singleton/pilot" },
              { url: "http://127.0.0.1:35869/#/run/run-1" },
              { url: "http://127.0.0.1:35869/#/attempt/A1" },
            ],
          },
        },
      ),
    ).toBe(true);

    // Fallback when Navigation API is unavailable.
    expect(
      shouldNavigateBackToCloseDialog(
        { pathname: "/run/run-1", search: "" },
        {
          origin: "http://127.0.0.1:35869",
          hash: "#/run/run-1",
          historyState: { idx: 1 },
          navigation: undefined,
        },
      ),
    ).toBe(true);
    expect(
      shouldNavigateBackToCloseDialog(
        { pathname: "/run/run-1", search: "" },
        {
          origin: "http://127.0.0.1:35869",
          hash: "#/run/run-1",
          historyState: { idx: 0 },
          navigation: undefined,
        },
      ),
    ).toBe(false);
  });
});
