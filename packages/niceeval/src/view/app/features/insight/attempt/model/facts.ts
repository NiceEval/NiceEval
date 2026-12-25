import type { ClosedAssertionFactValue } from "../../components/primitives/shared.ts";

export type Fact = ClosedAssertionFactValue;

export function factValue(value: null | boolean | number | string): Fact {
  return { kind: "value", value };
}

export function factFields(fields: readonly { readonly label: string; readonly value: Fact }[]): Fact {
  return { kind: "fields", fields };
}

export function factField(value: Fact | undefined, label: string): Fact | undefined {
  return value?.kind === "fields" ? value.fields.find((field) => field.label === label)?.value : undefined;
}

/** Author data has no declared shape, so it is rendered as labelled JSON. */
export function jsonFact(value: unknown): Fact {
  if (value === null || typeof value === "string" || typeof value === "boolean") return factValue(value);
  if (typeof value === "number")
    return Number.isFinite(value) ? factValue(value) : { kind: "unavailable", reason: "source-unavailable" };
  if (Array.isArray(value)) return { kind: "list", items: value.map(jsonFact) };
  if (typeof value !== "object") return { kind: "unavailable", reason: "source-unavailable" };
  return factFields(
    Object.entries(value).flatMap(([label, entry]) => (entry === undefined ? [] : [{ label, value: jsonFact(entry) }])),
  );
}

export function factText(value: Fact): string {
  switch (value.kind) {
    case "unavailable":
      return value.reason;
    case "value":
      return String(value.value);
    case "text":
      return value.text;
    case "list":
      return value.items.map(factText).join(", ");
    case "fields":
      return value.fields.map((field) => `${field.label}: ${factText(field.value)}`).join(" · ");
  }
}

const ROUTING_FIELDS: ReadonlySet<string> = new Set(["kind", "outcome"]);

/** A boolean matcher records only its own verdict here, which the page already shows. */
export function readerFact(value: Fact | undefined): Fact | undefined {
  if (value === undefined || value.kind === "unavailable") return undefined;
  if (value.kind !== "fields") return value;
  if (value.fields.length === 1 && value.fields[0]?.label === "$niceeval") return undefined;
  const fields = value.fields.filter((field) => !ROUTING_FIELDS.has(field.label));
  if (fields.length === 0) return undefined;
  return fields.length === 1 && fields[0]!.label === "value" ? fields[0]!.value : factFields(fields);
}
