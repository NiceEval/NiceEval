import type { InspectionSuccessDocumentFor } from "@niceeval/inspection/public.ts";

export type Attempt = InspectionSuccessDocumentFor<"attempt.get">["attempt"];
export type Trace = InspectionSuccessDocumentFor<"attempt.trace">["trace"];
export type TraceDetail = InspectionSuccessDocumentFor<"attempt.trace.detail">["detail"];
export type Timing = InspectionSuccessDocumentFor<"attempt.timing">["timing"];
export type Usage = InspectionSuccessDocumentFor<"attempt.usage">["usage"];
export type Sources = InspectionSuccessDocumentFor<"attempt.sources">["sources"];

type ListedAssertion = InspectionSuccessDocumentFor<"attempt.assertions">["assertions"][number];
type AssertionDetail = InspectionSuccessDocumentFor<"attempt.assertion.detail">["assertion"];

export type CompactAssertion = Extract<ListedAssertion, { readonly projection: "compact" }>;
export type UnreadAssertion = Exclude<ListedAssertion, { readonly entry: unknown }>;
export type FullAssertion = Exclude<
  Extract<AssertionDetail, { readonly entry: unknown }>,
  { readonly projection: "compact" }
>;
export type MatcherDebugger = NonNullable<
  Extract<FullAssertion["matcher"], { readonly state: "available" }>["debugger"]
>;

/** Full detail, or undefined when the document is a page, a summary, or a recorded absence. */
export function fullAssertion(assertion: AssertionDetail): FullAssertion | undefined {
  return "entry" in assertion && !("projection" in assertion) ? assertion : undefined;
}
