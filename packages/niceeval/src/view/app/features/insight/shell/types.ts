export type Locale = "en" | "zh-CN";

export type InsightTarget =
  | { readonly kind: "group"; readonly groupKind: "named" | "singleton"; readonly key: string }
  | { readonly kind: "experiment"; readonly experimentId: string }
  | { readonly kind: "run"; readonly runId: string }
  | { readonly kind: "attempt"; readonly locator: string };

export interface BackgroundLocation {
  readonly pathname: string;
  readonly search: string;
}

export interface InsightRouteState {
  readonly background: BackgroundLocation | undefined;
}

export interface InsightSurface {
  readonly location: BackgroundLocation;
  readonly target: InsightTarget;
  readonly presentation: "page" | "dialog";
}

export type InsightCloseTarget =
  | { readonly kind: "history"; readonly fallbackRoute: string }
  | { readonly kind: "replace"; readonly route: string };

export interface InsightSurfacePlan {
  readonly background: InsightSurface;
  readonly foreground: (InsightSurface & { readonly close: InsightCloseTarget }) | undefined;
}
