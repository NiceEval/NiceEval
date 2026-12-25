import { createHash } from "node:crypto";

/** Stable object-key encoding shared by the fingerprint and config recipes. */
export function stableIdentityJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableIdentityJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableIdentityJson(child)}`)
    .join(",")}}`;
}

/** Exact hashing recipe for frozen Eval input and configuration payloads. */
export function hashIdentityPayload(value: unknown): string {
  return createHash("sha256").update(stableIdentityJson(value)).digest("hex");
}

/** One planned position. `execution` is its execution identity; the grading identity is stored next to this digest. */
export interface SlotExecutionInput {
  readonly experimentId: string;
  readonly evalId: string;
  readonly attempt: number;
  readonly execution: string;
  readonly timeout: { readonly domain: string; readonly milliseconds: number } | undefined;
}

/** SHA-256 hex. Key order is fixed, so insertion order cannot change the Core digest. */
export function slotExecutionIdentityDigestHex(input: SlotExecutionInput): string {
  const { timeout } = input;
  const recipe = JSON.stringify({
    experimentId: input.experimentId,
    evalId: input.evalId,
    attempt: input.attempt,
    execution: input.execution,
    timeout: timeout === undefined ? null : { domain: timeout.domain, milliseconds: timeout.milliseconds },
  });
  return createHash("sha256").update(recipe, "utf8").digest("hex");
}
