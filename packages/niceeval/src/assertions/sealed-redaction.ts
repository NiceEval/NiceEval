// @concord-file
// @concord-implements docs/feature/eval/library/context.md#登记敏感值
import { mapEvidenceText } from "../sandbox/redaction.ts";
import type {
  AssertionCriterion,
  AssertionMaterial,
  AssertionSnapshotValue,
  MatcherQueryArtifact,
  MatcherQueryStep,
  MatcherRetainedRow,
} from "./api.ts";
import { captureFullAssertionSnapshot, fullAssertionContentOf } from "./full-content.ts";

type Redact = (value: string) => string;

/**
 * Stored criteria only name what was checked. Matching has already used the
 * original operands, so replacing text here cannot change a result.
 * Enums, ids and counts stay: a short command value could otherwise break them.
 */
export function redactCriterion(criterion: AssertionCriterion, redact: Redact): AssertionCriterion {
  switch (criterion.kind) {
    case "value-match":
      return "matcher" in criterion && criterion.matcher.state === "declared"
        ? { ...criterion, matcher: { ...criterion.matcher, name: redact(criterion.matcher.name) } }
        : criterion;
    case "occurrence":
      return criterion.matcher === undefined ? criterion : { ...criterion, matcher: redact(criterion.matcher) };
    case "judge-measurement":
    case "managed-score-measurement":
    case "agent-judge-measurement":
      return { ...criterion, name: redact(criterion.name) };
    case "third-party":
      return { ...criterion, name: redact(criterion.name), data: mapEvidenceText(criterion.data, redact) };
    case "sandbox-change-scope":
    case "sandbox-unchanged-within":
      return { ...criterion, paths: criterion.paths.map(redact) };
    case "sandbox-diff-paths":
    case "sandbox-in-diff":
      return { ...criterion, pattern: redact(criterion.pattern) };
    case "sandbox-result":
      switch (criterion.operation) {
        case "changed-paths":
          return { ...criterion, paths: criterion.paths.map(redact) };
        case "file-changed":
          return {
            ...criterion,
            path: redact(criterion.path),
            before: criterion.before === undefined ? undefined : redact(criterion.before),
            after: criterion.after === undefined ? undefined : redact(criterion.after),
          };
        case "file-deleted":
          return { ...criterion, path: redact(criterion.path) };
        case "not-in-diff":
          return { ...criterion, pattern: redact(criterion.pattern) };
        case "no-changes":
          return criterion;
      }
    case "sandbox-workspace-access": {
      const { match } = criterion;
      return {
        ...criterion,
        summary: redact(criterion.summary),
        match: {
          ...match,
          ...("path" in match ? { path: mapEvidenceText(match.path, redact) } : {}),
          ...("from" in match ? { from: mapEvidenceText(match.from, redact) } : {}),
          ...("to" in match ? { to: mapEvidenceText(match.to, redact) } : {}),
        } as typeof match,
      };
    }
    case "scope-status":
    case "direct-score":
      return criterion;
  }
}

function redactDifference(
  difference: AssertionSnapshotValue | undefined,
  redact: Redact,
): AssertionSnapshotValue | undefined {
  if (typeof difference !== "object" || difference === null || Array.isArray(difference))
    return mapEvidenceText(difference, redact);
  return Object.fromEntries(
    Object.entries(difference).map(([key, value]) => [key, key === "state" ? value : mapEvidenceText(value, redact)]),
  );
}

export function redactMatcherArtifact(artifact: MatcherQueryArtifact, redact: Redact): MatcherQueryArtifact {
  const step = (query: MatcherQueryStep): MatcherQueryStep => ({
    ...query,
    summary: mapEvidenceText(query.summary, redact),
  });
  const rows = (retained: readonly MatcherRetainedRow[]): readonly MatcherRetainedRow[] =>
    retained.map((row) => ({ ...row, difference: redactDifference(row.difference, redact) }));
  if (artifact.kind === "collection-filter")
    return { ...artifact, query: step(artifact.query), retainedRows: rows(artifact.retainedRows) };
  const { result } = artifact;
  return {
    ...artifact,
    querySteps: artifact.querySteps.map(step),
    retainedRows: rows(artifact.retainedRows),
    result:
      result.state === "mismatched"
        ? {
            ...result,
            failureFrontier: {
              ...result.failureFrontier,
              representatives: rows(result.failureFrontier.representatives),
            },
          }
        : result.state === "unavailable"
          ? { ...result, reason: redact(result.reason) }
          : result,
  };
}

/** Returns the same material when it holds no registered value. */
export function redactMaterial(
  material: AssertionMaterial,
  redact: Redact,
): { readonly material: AssertionMaterial; readonly fieldCount: number } {
  let fieldCount = 0;
  const text = (value: string): string => {
    const safe = redact(value);
    if (safe !== value) fieldCount++;
    return safe;
  };
  if (material.kind === "judge-image") return { material, fieldCount };
  if (material.kind === "record-attachment") {
    const preview = text(material.preview);
    return { material: fieldCount === 0 ? material : { ...material, preview }, fieldCount };
  }
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(visit);
    if (typeof value !== "object" || value === null) return value;
    const names = new Set<string>();
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        const safe = text(key);
        let name = safe;
        for (let suffix = 2; names.has(name); suffix++) name = `${safe}:${suffix}`;
        names.add(name);
        return [name, visit(entry)];
      }),
    );
  };
  // Full content lives beside the bounded value, so both have to be replaced.
  const full = fullAssertionContentOf(material);
  const safe = visit(full === undefined ? material.value : JSON.parse(full));
  if (fieldCount === 0) return { material, fieldCount };
  return {
    material:
      full === undefined
        ? { kind: "snapshot", value: safe as AssertionSnapshotValue }
        : captureFullAssertionSnapshot(safe).material,
    fieldCount,
  };
}
