import { experimentGroupOf, type ExperimentGroupIdentityValue } from "../../../../../shared/aggregate.ts";
import type {
  BackgroundLocation,
  InsightRouteState,
  InsightSurface,
  InsightSurfacePlan,
  InsightTarget,
} from "./types.ts";

export interface ViewCatalogSelection {
  readonly experiments: readonly string[];
  readonly runExperiments: readonly {
    readonly runId: string;
    readonly experimentId: string;
    readonly displayName: string;
  }[];
  readonly attemptExperiments: readonly { readonly locator: string; readonly experimentId: string }[];
}

interface ViewExperimentGroup {
  readonly identity: ExperimentGroupIdentityValue;
  readonly members: readonly string[];
  readonly route: string;
  readonly label: string;
}

export interface ViewManifest {
  readonly defaultRoute: string;
  readonly groups: readonly ViewExperimentGroup[];
  /** Results page of each known Attempt, whichever grading its address names; shown behind an Attempt that was opened by address. */
  readonly attemptRoutes: ReadonlyMap<string, string>;
}

export type ResultsScope = "current" | "recorded";

export function resultsScope(search: string): ResultsScope {
  return new URLSearchParams(search).get("scope") === "recorded" ? "recorded" : "current";
}

export function scopeSearch(scope: ResultsScope): string {
  return scope === "recorded" ? "?scope=recorded" : "";
}

/** Opens on the requested Run's group, or else on the first group that needs attention. */
export function viewManifest(
  catalog: ViewCatalogSelection,
  initialRunIds: readonly string[] = [],
  failingExperimentIds: readonly string[] = [],
): ViewManifest {
  const byKey = new Map<string, { readonly identity: ExperimentGroupIdentityValue; readonly members: string[] }>();
  for (const experimentId of [...new Set(catalog.experiments)].sort(compareCodeUnits)) {
    const identity = experimentGroupOf(experimentId);
    const current = byKey.get(identity.key) ?? { identity, members: [] };
    current.members.push(experimentId);
    byKey.set(identity.key, current);
  }
  const groups = [...byKey.values()]
    .sort((left, right) => compareCodeUnits(left.identity.key, right.identity.key))
    .map(({ identity, members }) => ({
      identity,
      members,
      route: groupRoute(identity),
      label: identity.key,
    }));
  const initialExperimentId = initialRunIds
    .map((runId) => catalog.runExperiments.find((candidate) => candidate.runId === runId)?.experimentId)
    .find((experimentId): experimentId is string => experimentId !== undefined);
  const groupOf = (experimentId: string) => groups.find(({ members }) => members.includes(experimentId));
  const defaultGroup =
    (initialExperimentId === undefined ? undefined : groupOf(initialExperimentId)) ??
    groups.find(({ members }) => members.some((experimentId) => failingExperimentIds.includes(experimentId))) ??
    groups[0];
  return {
    defaultRoute: defaultGroup?.route ?? "/",
    groups,
    attemptRoutes: new Map(
      catalog.attemptExperiments.flatMap(({ locator, experimentId }) => {
        const group = groupOf(experimentId);
        return group === undefined ? [] : [[executionOf(locator), group.route] as const];
      }),
    ),
  };
}

function executionOf(locator: string): string {
  return locator.split("/")[0]!;
}

/** The group a Results page belongs to, for a group address or a single Experiment. */
export function groupOfTarget(manifest: ViewManifest, target: InsightTarget): ViewExperimentGroup | undefined {
  if (target.kind === "experiment") return manifest.groups.find(({ members }) => members.includes(target.experimentId));
  if (target.kind !== "group") return undefined;
  return manifest.groups.find(
    ({ identity }) =>
      identity.kind === target.groupKind &&
      (identity.kind === "named" ? identity.groupId : identity.experimentId) === target.key,
  );
}

function groupRoute(identity: ExperimentGroupIdentityValue): string {
  return identity.kind === "named"
    ? `/group/named/${encodeURIComponent(identity.groupId)}`
    : `/group/singleton/${encodeURIComponent(identity.experimentId)}`;
}

export function targetForRoute(manifest: ViewManifest, route: string): InsightTarget | undefined {
  if (route === "/")
    return manifest.defaultRoute === "/"
      ? { kind: "group", groupKind: "singleton", key: "" }
      : targetForRoute(manifest, manifest.defaultRoute);
  if (!route.startsWith("/")) return undefined;
  const encoded = route.slice(1).replace(/\/$/u, "").split("/");
  try {
    return targetFromRouteParts(encoded.map(decodeRouterSegment));
  } catch {
    return undefined;
  }
}

function decodeRouterSegment(value: string): string {
  return decodeURIComponent(value).replace(/%2F/gu, "/");
}

export function targetFromRouteParts(parts: readonly string[]): InsightTarget | undefined {
  if (parts.length === 3 && parts[0] === "group" && (parts[1] === "named" || parts[1] === "singleton") && parts[2]) {
    return { kind: "group", groupKind: parts[1], key: parts[2] };
  }
  if (parts[0] === "attempt" && (parts.length === 2 || parts.length === 3) && parts.every((part) => part !== ""))
    return { kind: "attempt", locator: `@${parts.slice(1).join("/")}` };
  if (parts.length !== 2 || !parts[1]) return undefined;
  if (parts[0] === "experiment") return { kind: "experiment", experimentId: parts[1] };
  if (parts[0] === "run") return { kind: "run", runId: parts[1] };
  return undefined;
}

export function resolveSurfacePlan(
  manifest: ViewManifest,
  location: BackgroundLocation & { readonly state?: unknown },
): InsightSurfacePlan {
  const route = location.pathname;
  const target = targetForRoute(manifest, route);
  if (target === undefined) throw new Error("Insight route target is malformed.");
  const current = surface(location, target, "page");
  if (target.kind === "group" || target.kind === "experiment") return { background: current, foreground: undefined };

  const routeState = insightRouteState(location.state);
  const background =
    routeState?.background === undefined ? undefined : pageSurfaceForRoute(manifest, routeState.background);
  if (target.kind === "run" && background === undefined) return { background: current, foreground: undefined };
  if (background !== undefined) {
    return {
      background,
      foreground: {
        ...surface(location, target, "dialog"),
        close: {
          kind: "history",
          fallbackRoute: `${background.location.pathname}${background.location.search}`,
        },
      },
    };
  }

  const defaultRoute =
    (target.kind === "attempt" ? manifest.attemptRoutes.get(executionOf(target.locator)) : undefined) ??
    manifest.defaultRoute;
  const defaultLocation = { pathname: defaultRoute, search: "" };
  const defaultTarget = targetForRoute(manifest, defaultLocation.pathname);
  if (defaultTarget === undefined) throw new Error("Insight default route target is missing.");
  return {
    background: surface(defaultLocation, defaultTarget, "page"),
    foreground: {
      ...surface(location, target, "dialog"),
      close: { kind: "replace", route: defaultRoute },
    },
  };
}

interface DialogCloseHistorySnapshot {
  readonly origin: string;
  readonly hash: string;
  readonly historyState: unknown;
  readonly navigation:
    | {
        readonly canGoBack: boolean;
        readonly currentEntry: { readonly index: number } | null;
        entries(): readonly { readonly url: string | null }[];
      }
    | undefined;
}

/**
 * Only step browser history back when the browser is still positioned on the
 * dialog route and the previous entry stays inside this View origin.
 * Otherwise replace to the background route so closing a dialog cannot exit to
 * `about:blank` or an external page.
 */
export function shouldNavigateBackToCloseDialog(
  foregroundLocation: BackgroundLocation,
  snapshot: DialogCloseHistorySnapshot,
): boolean {
  const foregroundRoute = `${foregroundLocation.pathname}${foregroundLocation.search}`;
  const rawHash = snapshot.hash.startsWith("#/") ? snapshot.hash.slice(1) : "/";
  const currentHashRoute = rawHash.split("#", 1)[0] ?? "/";
  if (currentHashRoute !== foregroundRoute) return false;
  if (snapshot.navigation !== undefined) {
    if (!snapshot.navigation.canGoBack || snapshot.navigation.currentEntry === null) return false;
    const previous = snapshot.navigation.entries()[snapshot.navigation.currentEntry.index - 1];
    if (previous?.url === null || previous?.url === undefined) return false;
    try {
      return new URL(previous.url).origin === snapshot.origin;
    } catch {
      return false;
    }
  }
  const state = snapshot.historyState;
  return (
    typeof state === "object" && state !== null && "idx" in state && typeof state.idx === "number" && state.idx > 0
  );
}

export function surfaceKey(surface: InsightSurface): string {
  // Results keep their controls mounted while the scope in the address changes.
  if (surface.target.kind === "group" || surface.target.kind === "experiment")
    return `${surface.target.kind}:${surface.location.pathname}`;
  return `${surface.target.kind}:${surface.location.pathname}:${surface.location.search ?? ""}`;
}

function pageSurfaceForRoute(manifest: ViewManifest, location: BackgroundLocation): InsightSurface | undefined {
  const target = targetForRoute(manifest, location.pathname);
  if (target === undefined || target.kind === "attempt") return undefined;
  return surface(location, target, "page");
}

function surface(
  location: BackgroundLocation,
  target: InsightTarget,
  presentation: InsightSurface["presentation"],
): InsightSurface {
  return {
    location: {
      pathname: location.pathname,
      search: location.search,
    },
    target,
    presentation,
  };
}

function insightRouteState(value: unknown): InsightRouteState | undefined {
  if (value === null || typeof value !== "object" || !("background" in value)) return undefined;
  const background = value.background;
  if (
    background === null ||
    typeof background !== "object" ||
    !("pathname" in background) ||
    typeof background.pathname !== "string"
  ) {
    return undefined;
  }
  const search = "search" in background && typeof background.search === "string" ? background.search : "";
  return { background: { pathname: background.pathname, search } };
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
