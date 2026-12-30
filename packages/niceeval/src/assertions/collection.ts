// @concord-file
// @concord-implements docs/feature/assertions/library/scoped-assertions.md
// @concord-implements docs/feature/assertions/architecture/evidence.md
// @concord-implements docs/feature/eval/use-case/calledtool.md
import { Effect } from "effect";
import { omitUndefined } from "../shared/omit-undefined.ts";

import type {
  AssertionCoverage,
  AssertionCriterion,
  AssertionLimitation,
  BooleanAssertionEvaluation,
  BooleanAssertionRegistration,
  MatcherSourceSnapshot,
} from "./api.ts";
import {
  evaluateMatcherCollection,
  evaluateMatcherOrder,
  interruptedMatcherArtifact,
  type MatcherQuery,
  type MatcherSourceRow,
} from "./matcher-artifact.ts";
import type { LogicalToolOccurrence } from "../o11y/types.ts";
import {
  collectionMatchSpecOf,
  createMatchDiagnostic,
  assertionEventOccurrence,
  evaluateBooleanMatch,
  isManagedEventMatch,
  isManagedCollectionMatch,
  isManagedToolMatch,
  isNumericComparisonMatch,
  isSkillEventMatch,
  looksLikeCollectionMatch,
  type BooleanMatchEvaluation,
  type CollectionMatch,
  type EventMatch,
  type EventOccurrenceView,
  type ManagedEventOccurrences,
  type ManagedToolCalls,
  type NumericMaterial,
  type ToolMatch,
  type ToolMatchQuantifier,
  type ToolOccurrenceView,
} from "./match.ts";
import { numericBooleanRegistration } from "./numeric.ts";
import { captureAssertionSnapshot } from "./runtime.ts";

type ProjectedMatcherCandidate<Candidate> =
  | { readonly state: "available"; readonly value: Candidate }
  | { readonly state: "unavailable"; readonly reason: string };

export interface ManagedToolCallsSidecar {
  readonly scope: "turn" | "session" | "attempt";
  readonly cardinality: NumericMaterial;
  readonly sourceSnapshot: MatcherSourceSnapshot;
  readonly rows: readonly MatcherSourceRow<ProjectedMatcherCandidate<LogicalToolOccurrence>>[];
  readonly coverage: AssertionCoverage;
  readonly limitations: readonly AssertionLimitation[];
  readonly actionsCoverage: unknown;
  readonly orphanFinishCount: number;
  readonly snapshot: unknown;
}

const managedToolCallsSidecars = new WeakMap<object, ManagedToolCallsSidecar>();

export interface ManagedEventOccurrencesSidecar {
  readonly scope: "turn" | "session" | "attempt";
  readonly sourceSnapshot: MatcherSourceSnapshot;
  readonly rows: readonly MatcherSourceRow<{ readonly state: "available"; readonly value: EventOccurrenceView }>[];
  readonly coverage: unknown;
  readonly snapshot: unknown;
  readonly unassociatedOperation: boolean;
}

const managedEventOccurrencesSidecars = new WeakMap<object, ManagedEventOccurrencesSidecar>();

function occurrenceView(row: MatcherSourceRow<ProjectedMatcherCandidate<LogicalToolOccurrence>>): ToolOccurrenceView {
  if (row.candidate.state !== "available") {
    return Object.freeze({ name: "unknown" });
  }
  const occurrence = row.candidate.value;
  const name =
    occurrence.name.canonical === undefined || occurrence.name.canonical === "unknown"
      ? occurrence.name.original
      : occurrence.name.canonical;
  return Object.freeze({
    name,
    ...(occurrence.input.state === "unavailable" ? {} : { input: occurrence.input.value }),
    ...(occurrence.output.state === "unavailable" ? {} : { output: occurrence.output.value }),
    ...(occurrence.lifecycle.state === "available" ? { status: occurrence.lifecycle.status } : {}),
  });
}

function foldedSourceSnapshot(
  snapshot: MatcherSourceSnapshot,
  incompleteReason: string | undefined,
): MatcherSourceSnapshot {
  if (snapshot.collectionAtCut === "unavailable") return snapshot;
  if (snapshot.collectionAtCut === "partial" || incompleteReason !== undefined) {
    return snapshot.collectionAtCut === "partial" ? snapshot : { ...snapshot, collectionAtCut: "partial" as const };
  }
  return snapshot;
}

function cardinalityMaterial(input: {
  readonly collectionAtCut: MatcherSourceSnapshot["collectionAtCut"];
  readonly knownLength: number;
}): NumericMaterial {
  if (input.collectionAtCut === "unavailable") {
    return {
      state: "unavailable" as const,
      reason: "source-unavailable",
      unit: undefined,
      provenance: undefined,
    };
  }
  if (input.collectionAtCut === "complete") {
    return {
      state: "exact" as const,
      value: input.knownLength,
      unit: undefined,
      provenance: undefined,
    };
  }
  return {
    state: "lower-bound" as const,
    value: input.knownLength,
    unit: undefined,
    provenance: undefined,
  };
}

function cardinalityCoverage(material: NumericMaterial): {
  readonly coverage: AssertionCoverage;
  readonly limitations: readonly AssertionLimitation[];
} {
  if (material.state === "unavailable") {
    return {
      coverage: { state: "unavailable" as const, reason: "source-unavailable" as const },
      limitations: [],
    };
  }
  if (material.state === "lower-bound") {
    return {
      coverage: { state: "partial" as const, reason: "provider-limited" as const },
      limitations: [{ kind: "provider-limited" as const }],
    };
  }
  return {
    coverage: { state: "complete" as const },
    limitations: [],
  };
}

export function freezeManagedToolCalls(input: {
  readonly scope: "turn" | "session" | "attempt";
  readonly sourceSnapshot: MatcherSourceSnapshot;
  readonly rows: readonly MatcherSourceRow<ProjectedMatcherCandidate<LogicalToolOccurrence>>[];
  readonly incompleteReason?: string;
  readonly actionsCoverage: unknown;
  readonly orphanFinishCount: number;
  readonly snapshot: unknown;
}): ManagedToolCalls {
  const views = input.rows.map(occurrenceView);
  const collection = Object.freeze(views) as ManagedToolCalls;
  const sourceSnapshot = foldedSourceSnapshot(input.sourceSnapshot, input.incompleteReason);
  const cardinality = cardinalityMaterial({
    collectionAtCut: sourceSnapshot.collectionAtCut,
    knownLength: input.rows.length,
  });
  const coverage = cardinalityCoverage(cardinality);
  managedToolCallsSidecars.set(collection, {
    scope: input.scope,
    cardinality,
    sourceSnapshot,
    rows: input.rows,
    coverage: coverage.coverage,
    limitations: coverage.limitations,
    actionsCoverage: input.actionsCoverage,
    orphanFinishCount: input.orphanFinishCount,
    snapshot: input.snapshot,
  });
  return collection;
}

export function managedToolCallsSidecarOf(value: unknown): ManagedToolCallsSidecar | undefined {
  return typeof value === "object" && value !== null ? managedToolCallsSidecars.get(value) : undefined;
}

function eventOccurrenceView(event: EventOccurrenceView): EventOccurrenceView {
  switch (event.type) {
    case "message":
      return Object.freeze({ type: event.type, role: event.role, text: event.text });
    case "skill.loaded":
      return Object.freeze({ type: event.type, skill: event.skill });
    case "operation.started":
      return Object.freeze({
        type: event.type,
        tool: Object.freeze({ name: event.tool.name }),
      });
    case "operation.finished":
      return Object.freeze({
        type: event.type,
        tool: Object.freeze({ name: event.tool.name }),
        status: event.status,
      });
    case "context.injected":
      return Object.freeze({
        type: event.type,
        text: event.text,
        ...(event.source === undefined ? {} : { source: event.source }),
      });
    case "compaction":
      return Object.freeze({
        type: event.type,
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      });
    case "subagent":
      return Object.freeze({
        type: event.type,
        name: event.name,
        state: event.state,
      });
    case "input.requested":
      return Object.freeze({
        type: event.type,
        ...(event.prompt === undefined ? {} : { prompt: event.prompt }),
        ...(event.action === undefined ? {} : { action: event.action }),
      });
    case "error":
      return Object.freeze({
        type: event.type,
        message: event.message,
      });
  }
}

export function freezeManagedEventOccurrences(input: ManagedEventOccurrencesSidecar): ManagedEventOccurrences {
  const views = input.rows.map((row) => eventOccurrenceView(row.candidate.value));
  const collection = Object.freeze(views) as ManagedEventOccurrences;
  managedEventOccurrencesSidecars.set(collection, input);
  return collection;
}

export function managedEventOccurrencesSidecarOf(value: unknown): ManagedEventOccurrencesSidecar | undefined {
  return typeof value === "object" && value !== null ? managedEventOccurrencesSidecars.get(value) : undefined;
}

function unavailableMatcherCandidate(reason: string): BooleanMatchEvaluation<never> {
  return {
    state: "unavailable" as const,
    reason,
    diagnostic: createMatchDiagnostic(
      "source-candidate-unavailable",
      "the matcher candidate could not be resolved from the immutable source ledger",
      [],
      undefined,
      undefined,
      reason,
    ),
    receipt: undefined,
  };
}

function toolMatchEvaluation(
  occurrence: LogicalToolOccurrence,
  result: BooleanMatchEvaluation<unknown>,
): BooleanMatchEvaluation<unknown> {
  if (occurrence.lifecycle.state === "opaque" && result.state === "matched") {
    return {
      state: "unavailable" as const,
      reason: `tool-lifecycle-unavailable:${occurrence.lifecycle.reason}`,
      diagnostic: createMatchDiagnostic(
        "tool-lifecycle-unavailable",
        "the matching tool lifecycle is incomplete",
        [],
        undefined,
        undefined,
        occurrence.lifecycle.reason,
      ),
      receipt: undefined,
    };
  }
  return result;
}

export function toolMatcherQuery(
  match: ToolMatch,
  summary: import("./api.ts").AssertionSnapshotValue = {
    matcher: match.name,
  },
): MatcherQuery<ProjectedMatcherCandidate<LogicalToolOccurrence>> {
  return {
    summary,
    evaluate: async (candidate: ProjectedMatcherCandidate<LogicalToolOccurrence>) =>
      candidate.state === "unavailable"
        ? unavailableMatcherCandidate(candidate.reason)
        : toolMatchEvaluation(candidate.value, await evaluateBooleanMatch(match, candidate.value)),
  };
}

export function eventMatcherQuery(
  match: EventMatch,
  summary: import("./api.ts").AssertionSnapshotValue = { matcher: match.name },
): MatcherQuery<ProjectedMatcherCandidate<EventOccurrenceView>> {
  return {
    summary,
    evaluate: async (candidate: ProjectedMatcherCandidate<EventOccurrenceView>) => {
      if (candidate.state === "unavailable") return unavailableMatcherCandidate(candidate.reason);
      const result = await evaluateBooleanMatch(match, candidate.value);
      const occurrence = assertionEventOccurrence(candidate.value);
      return occurrence === undefined ? result : toolMatchEvaluation(occurrence, result);
    },
  };
}

function occurrenceAssertion(quantifier: ToolMatchQuantifier): "present" | "absent" | "count" {
  if (quantifier.kind === "absent") return "absent";
  if (quantifier.kind === "exact") return "count";
  return quantifier.kind === "at-least" && quantifier.count === 1 ? "present" : "count";
}

function occurrenceCriterion(
  scope: "turn" | "session" | "attempt",
  matcher: string | undefined,
  quantifier: ToolMatchQuantifier,
): Extract<AssertionCriterion, { readonly kind: "occurrence" }> {
  return {
    kind: "occurrence" as const,
    scope,
    occurrence: "tool" as const,
    assertion: occurrenceAssertion(quantifier),
    matcher,
    quantifier:
      quantifier.kind === "absent" ? { kind: "absent" as const } : { kind: quantifier.kind, count: quantifier.count },
  };
}

function orderCriterion(scope: "turn" | "session", matches: readonly ToolMatch[]): AssertionCriterion {
  return {
    kind: "occurrence" as const,
    scope,
    occurrence: "tool" as const,
    assertion: "order" as const,
    matcher: matches.map((match) => match.name).join(", "),
    quantifier: undefined,
  };
}

function matchedSubject<Subject>(
  evaluation: BooleanAssertionEvaluation<void>,
  subject: Subject,
): BooleanAssertionEvaluation<Subject> {
  if (evaluation.state === "matched") {
    return { ...evaluation, value: subject };
  }
  return evaluation as BooleanAssertionEvaluation<Subject>;
}

export function collectionMatchRegistration<Subject>(
  subject: Subject,
  match: unknown,
): BooleanAssertionRegistration<Subject> {
  const sidecar = managedToolCallsSidecarOf(subject);
  const eventSidecar = managedEventOccurrencesSidecarOf(subject);
  if (isNumericComparisonMatch(match)) {
    if (eventSidecar !== undefined) {
      throw new TypeError("numeric Match cannot be used with managed eventOccurrences");
    }
    if (sidecar !== undefined) {
      const captured = captureAssertionSnapshot({
        ...omitUndefined(sidecar.cardinality),
        cut: sidecar.snapshot,
        coverage: sidecar.coverage,
        collection: "tool-calls",
        scope: sidecar.scope,
      });
      return numericBooleanRegistration({
        match,
        criterionSubject: {
          kind: "collection-cardinality" as const,
          collection: "tool-calls" as const,
          scope: sidecar.scope,
        },
        material: sidecar.cardinality,
        captured: {
          ...captured,
          coverage: sidecar.coverage,
          limitations: sidecar.limitations,
        },
        matchedValue: () => subject,
      });
    }
    if (!Array.isArray(subject)) {
      throw new TypeError("a numeric collection Match requires an array subject");
    }
    const material = {
      state: "exact" as const,
      value: subject.length,
      unit: undefined,
      provenance: undefined,
    };
    const captured = captureAssertionSnapshot({
      ...omitUndefined(material),
      cut: { kind: "author-array" as const },
      coverage: { state: "complete" as const },
      derivation: { kind: "explicit-value" as const },
    });
    return numericBooleanRegistration({
      match,
      criterionSubject: { kind: "explicit-value" as const },
      material,
      captured,
      matchedValue: () => subject,
    });
  }

  const spec =
    isManagedToolMatch(match) || isManagedEventMatch(match)
      ? {
          kind: "occurrence" as const,
          domain: isManagedEventMatch(match) ? ("event" as const) : ("tool" as const),
          item: match,
          quantifier: { kind: "at-least" as const, count: 1 },
        }
      : (() => {
          if (!isManagedCollectionMatch(match)) {
            if (looksLikeCollectionMatch(match)) {
              throw new TypeError("t.check() match must be a collection Match created by niceeval/expect");
            }
            throw new TypeError("t.check() match must be a ToolMatch or collection Match created by niceeval/expect");
          }
          return collectionMatchSpecOf(match);
        })();
  const domainSidecar = spec.domain === "event" ? eventSidecar : sidecar;
  if (domainSidecar === undefined) {
    throw new TypeError(
      spec.kind === "in-order"
        ? `inOrder() requires managed ${spec.domain === "event" ? "eventOccurrences" : "toolCalls"}`
        : `${spec.domain === "event" ? "EventMatch" : "ToolMatch"} occurrence checks require managed ${spec.domain === "event" ? "eventOccurrences" : "toolCalls"}`,
    );
  }
  if (spec.domain === "event") {
    const managed = eventSidecar!;
    if (spec.kind === "occurrence") {
      const item = spec.item as EventMatch;
      const occurrence = isSkillEventMatch(item) ? ("skill" as const) : ("event" as const);
      const query = eventMatcherQuery(item, { matcher: item.name, quantifier: spec.quantifier });
      const captured = captureAssertionSnapshot({
        scope: managed.scope,
        occurrence,
        matcher: item.name,
        quantifier: spec.quantifier,
        candidateCount: managed.rows.length,
        unassociatedOperation: managed.unassociatedOperation,
        coverage: managed.coverage,
        snapshot: managed.snapshot,
      });
      return {
        criterion: {
          ...occurrenceCriterion(managed.scope, item.name, spec.quantifier),
          occurrence,
        },
        subject: captured.material,
        coverage: captured.coverage,
        limitations: captured.limitations,
        interruptedMatcherArtifact: interruptedMatcherArtifact({
          sourceSnapshot: managed.sourceSnapshot,
          sourceRows: managed.rows.length,
          queries: [query.summary],
          kind: "collection-filter",
        }),
        evaluate: () =>
          Effect.tryPromise({
            try: async () =>
              matchedSubject(
                await evaluateMatcherCollection({
                  sourceSnapshot: managed.sourceSnapshot,
                  rows: managed.rows,
                  query,
                  quantifier: spec.quantifier,
                }),
                subject,
              ),
            catch: (error) => error,
          }),
        terminalEvidence: () => [],
        terminalCriterion: () => ({
          ...occurrenceCriterion(managed.scope, item.name, spec.quantifier),
          occurrence,
        }),
        terminalReceipt: () => undefined,
        evidence: [],
      };
    }
    if (managed.scope === "attempt" || managed.sourceSnapshot.scope === "attempt") {
      throw new TypeError("inOrder() is unavailable at Attempt scope");
    }
    const orderedSourceSnapshot = managed.sourceSnapshot as Exclude<
      MatcherSourceSnapshot,
      { readonly scope: "attempt" }
    >;
    const matches = spec.matches as readonly EventMatch[];
    const queries = matches.map(eventMatcherQuery);
    const captured = captureAssertionSnapshot({
      scope: managed.scope,
      occurrence: "event",
      assertion: "event-order",
      matches: matches.map((item) => item.name),
      candidateCount: managed.rows.length,
      coverage: managed.coverage,
      snapshot: managed.snapshot,
    });
    return {
      criterion: {
        kind: "occurrence" as const,
        scope: managed.scope,
        occurrence: "event" as const,
        assertion: "order" as const,
        matcher: matches.map((item) => item.name).join(", "),
        quantifier: undefined,
      },
      subject: captured.material,
      coverage: captured.coverage,
      limitations: captured.limitations,
      interruptedMatcherArtifact: interruptedMatcherArtifact({
        sourceSnapshot: orderedSourceSnapshot,
        sourceRows: managed.rows.length,
        queries: queries.map((query) => query.summary),
        kind: "ordered-sequence",
      }),
      evaluate: () =>
        Effect.tryPromise({
          try: async () =>
            matchedSubject(
              await evaluateMatcherOrder({
                sourceSnapshot: orderedSourceSnapshot,
                rows: managed.rows,
                queries,
              }),
              subject,
            ),
          catch: (error) => error,
        }),
      terminalEvidence: () => [],
      terminalCriterion: () => ({
        kind: "occurrence",
        scope: managed.scope,
        occurrence: "event",
        assertion: "order",
        matcher: matches.map((item) => item.name).join(", "),
        quantifier: undefined,
      }),
      terminalReceipt: () => undefined,
      evidence: [],
    };
  }
  if (sidecar === undefined) throw new TypeError("ToolMatch occurrence checks require a managed toolCalls collection");
  if (spec.kind === "occurrence") {
    const item = spec.item as ToolMatch;
    const query = toolMatcherQuery(item, {
      matcher: item.name,
      quantifier: spec.quantifier,
    });
    const captured = captureAssertionSnapshot({
      scope: sidecar.scope,
      occurrence: "tool",
      matcher: item.name,
      quantifier: spec.quantifier,
      candidateCount: sidecar.rows.length,
      orphanFinishCount: sidecar.orphanFinishCount,
      coverage: sidecar.actionsCoverage,
      snapshot: sidecar.snapshot,
    });
    return {
      criterion: occurrenceCriterion(sidecar.scope, item.name, spec.quantifier),
      subject: captured.material,
      coverage: captured.coverage,
      limitations: captured.limitations,
      interruptedMatcherArtifact: interruptedMatcherArtifact({
        sourceSnapshot: sidecar.sourceSnapshot,
        sourceRows: sidecar.rows.length,
        queries: [query.summary],
        kind: "collection-filter",
      }),
      evaluate: () =>
        Effect.tryPromise({
          try: async () =>
            matchedSubject(
              await evaluateMatcherCollection({
                sourceSnapshot: sidecar.sourceSnapshot,
                rows: sidecar.rows,
                query,
                quantifier: spec.quantifier,
              }),
              subject,
            ),
          catch: (error) => error,
        }),
      terminalEvidence: () => [],
      terminalCriterion: () => occurrenceCriterion(sidecar.scope, item.name, spec.quantifier),
      terminalReceipt: () => undefined,
      evidence: [],
    };
  }

  if (sidecar.sourceSnapshot.scope === "attempt" || sidecar.scope === "attempt") {
    throw new TypeError("inOrder() is unavailable at Attempt scope");
  }
  const orderedSourceSnapshot = sidecar.sourceSnapshot;
  const toolMatches = spec.matches as readonly ToolMatch[];
  const queries = toolMatches.map(toolMatcherQuery);
  const captured = captureAssertionSnapshot({
    scope: sidecar.scope,
    assertion: "tool-order",
    matches: toolMatches.map((item) => item.name),
    candidateCount: sidecar.rows.length,
    coverage: sidecar.coverage,
    snapshot: sidecar.snapshot,
  });
  return {
    criterion: orderCriterion(sidecar.scope, toolMatches),
    subject: captured.material,
    coverage: captured.coverage,
    limitations: captured.limitations,
    interruptedMatcherArtifact: interruptedMatcherArtifact({
      sourceSnapshot: orderedSourceSnapshot,
      sourceRows: sidecar.rows.length,
      queries: queries.map((query) => query.summary),
      kind: "ordered-sequence",
    }),
    evaluate: () =>
      Effect.tryPromise({
        try: async () =>
          matchedSubject(
            await evaluateMatcherOrder({
              sourceSnapshot: orderedSourceSnapshot,
              rows: sidecar.rows,
              queries,
            }),
            subject,
          ),
        catch: (error) => error,
      }),
    terminalEvidence: () => [],
    terminalCriterion: () => orderCriterion(orderedSourceSnapshot.scope, toolMatches),
    terminalReceipt: () => undefined,
    evidence: [],
  };
}

export type { CollectionMatch };
