import type {
  AssertionEvidenceContent,
  AssertionImagePreview,
} from "../../components/primitives/assertion-evidence.tsx";
import { materialFact } from "./assertions.ts";
import type { FullAssertion } from "./documents.ts";
import { factFields, factValue, jsonFact, type Fact } from "./facts.ts";
import { matcherDebuggerContent } from "./matcher.ts";

type DiagnosticNode = FullAssertion["check"];

/** Everything recorded about one Assertion, in the vocabulary of the evidence renderer. */
export function assertionEvidence(
  assertion: FullAssertion,
  locator: string,
  generationId: string,
): AssertionEvidenceContent {
  const { entry, matcher } = assertion;
  const images = assertionImages(entry, locator, generationId);
  return {
    source: sourceFact(entry),
    check: availableFact(entry.criterion),
    observed: observedFact(entry, matcher),
    expected: availableFact(entry.policy.condition),
    explanation: explanationFact(entry, assertion.check),
    matcherDebugger: matcherDebuggerContent(matcher, locator),
    ...(images.length === 0 ? {} : { images }),
  };
}

function availableFact(value: { readonly state: string; readonly value?: unknown }): Fact {
  return value.state === "available" ? jsonFact(value.value) : { kind: "unavailable", reason: "not-recorded" };
}

function observedFact(entry: FullAssertion["entry"], matcher: FullAssertion["matcher"]): Fact {
  const observed: Fact = entry.evaluation.observed;
  const receipt =
    entry.evaluation.kind === "ordinary"
      ? entry.evaluation.receipt
      : matcher.state === "available" && !Array.isArray(matcher.comparator)
        ? matcher.receipt
        : undefined;
  return factFields([
    ...(observed.kind === "fields" ? observed.fields : [{ label: "value", value: observed }]),
    ...(receipt === undefined || receipt === null ? [] : [{ label: "receipt", value: jsonFact(receipt) }]),
  ]);
}

function sourceFact(entry: FullAssertion["entry"]): Fact {
  const { materials } = entry;
  const evidence = materials.evidence.map(materialFact);
  const limitations = materials.limitations.map(jsonFact);
  const audit = entry.agentJudgeAudit ?? entry.scoreMatchAudit;
  return factFields([
    { label: "input", value: materialFact(materials.source) },
    ...(entry.judgeMaterial === undefined ? [] : [{ label: "judge material", value: jsonFact(entry.judgeMaterial) }]),
    ...(audit === undefined ? [] : [{ label: "model evaluation", value: jsonFact(audit) }]),
    ...(evidence.length === 0 ? [] : [{ label: "evidence", value: { kind: "list" as const, items: evidence } }]),
    { label: "coverage", value: jsonFact(materials.coverage) },
    ...(limitations.length === 0
      ? []
      : [{ label: "limitations", value: { kind: "list" as const, items: limitations } }]),
  ]);
}

function explanationFact(entry: FullAssertion["entry"], check: DiagnosticNode): Fact {
  const retention = entry.explanationRetention;
  const retained = retention.state === "retained" ? withEvidenceLabels(retention.value) : undefined;
  if (retained?.kind !== "fields") return diagnosticFact(check);
  const labels = new Set(retained.fields.map((field) => field.label));
  return factFields([
    ...retained.fields,
    ...diagnosticFields(check).filter((field) => field.label !== "code" && !labels.has(field.label)),
  ]);
}

/** Retained diagnostics name the same two facts `observed` and `message`. */
function withEvidenceLabels(value: Fact): Fact {
  if (value.kind === "list") return { kind: "list", items: value.items.map(withEvidenceLabels) };
  if (value.kind !== "fields") return value;
  const labels = new Set(value.fields.map((field) => field.label));
  const rename = (label: string): string => {
    if (label === "observed" && !labels.has("received")) return "received";
    if (label === "message" && !labels.has("reason")) return "reason";
    return label;
  };
  return factFields(
    value.fields.map((field) => ({ label: rename(field.label), value: withEvidenceLabels(field.value) })),
  );
}

function diagnosticFields(node: DiagnosticNode): { readonly label: string; readonly value: Fact }[] {
  return [
    { label: "code", value: factValue(node.label) },
    ...(node.expected === null ? [] : [{ label: "expected", value: conditionFact(node.expected) }]),
    ...(node.observed === null ? [] : [{ label: "received", value: node.observed }]),
    ...(node.reason === null ? [] : [{ label: "reason", value: factValue(node.reason) }]),
  ];
}

function conditionFact(value: NonNullable<DiagnosticNode["expected"]>): Fact {
  switch (value.kind) {
    case "text":
    case "value":
    case "unavailable":
    case "fields":
    case "list":
      return value;
    default:
      return jsonFact(value);
  }
}

function diagnosticFact(node: DiagnosticNode): Fact {
  return factFields([
    ...diagnosticFields(node),
    {
      label: "children",
      value: {
        kind: "list",
        items: node.children.map((child, index) =>
          factFields([
            { label: "index", value: factValue(index) },
            { label: "label", value: factValue(child.label) },
            {
              label: "state",
              value: factValue(child.state === "matched" || child.state === "mismatched" ? child.state : "unavailable"),
            },
            { label: "diagnostic", value: diagnosticFact(child) },
          ]),
        ),
      },
    },
  ]);
}

function assertionImages(
  entry: FullAssertion["entry"],
  locator: string,
  generationId: string,
): readonly AssertionImagePreview[] {
  const { scoreMatchAudit, agentJudgeAudit } = entry;
  const images =
    scoreMatchAudit?.state === "available" && scoreMatchAudit.audit.kind === "images"
      ? scoreMatchAudit.audit.images
      : agentJudgeAudit?.state === "available"
        ? (agentJudgeAudit.audit.images ?? [])
        : [];
  return images.map((image) => ({
    imageId: image.imageId,
    mediaType: image.mediaType,
    byteLength: image.byteLength,
    paths: image.paths,
    label: image.label === undefined || image.label.trim() === "" ? undefined : image.label,
    url: `/_niceeval/assertion-image?${new URLSearchParams({
      locator,
      assertionId: entry.entryId,
      imageId: image.imageId,
      generationId,
    })}`,
  }));
}
