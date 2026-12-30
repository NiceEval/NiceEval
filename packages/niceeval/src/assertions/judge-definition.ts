// @concord-file
// @concord-implements docs/feature/judge/architecture.md

import * as Predicate from "effect/Predicate";
import type { GradeAnchor } from "./judge.ts";

const DEFAULT_ANCHORS = [
  { measurement: 0, description: "Does not satisfy the rubric." },
  { measurement: 1, description: "Fully satisfies the rubric." },
];
const DEFAULT_ANCHOR_ONLY_RUBRIC = "Score the material against the supplied anchors.";

export interface NormalizedJudgeCriterion {
  readonly point: string;
  readonly weight: number;
}

export function exactDataObject(
  value: unknown,
  label: string,
  keys: readonly string[],
): Readonly<Record<string, unknown>> {
  if (!Predicate.isObject(value) || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  let ownKeys: readonly PropertyKey[];
  try {
    ownKeys = Reflect.ownKeys(value);
  } catch {
    throw new TypeError(`${label} cannot be reflected`);
  }
  const captured: Array<readonly [string, unknown]> = [];
  for (const key of ownKeys) {
    if (typeof key !== "string" || !keys.includes(key))
      throw new TypeError(`${label} has unknown option ${String(key)}`);
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new TypeError(`${label}.${key} cannot be reflected`);
    }
    if (descriptor === undefined || !("value" in descriptor))
      throw new TypeError(`${label}.${key} must be a data property`);
    captured.push([key, descriptor.value]);
  }
  return Object.fromEntries(captured);
}
export function requiredJudgeText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new TypeError(`${label} must be non-empty`);
  return value;
}
export function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new TypeError(`${label} must be a positive safe integer`);
  return value;
}
function positiveFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw new TypeError(`${label} must be a positive finite number`);
  return value;
}

function parseAnchorScale(rawAnchors: object): readonly GradeAnchor[] {
  let ownKeys: readonly PropertyKey[];
  try {
    ownKeys = Reflect.ownKeys(rawAnchors);
  } catch {
    throw new TypeError("Judge anchors cannot be reflected");
  }
  if (ownKeys.length < 2) throw new TypeError("Judge anchors must contain at least 2 entries");
  const seen = new Set<number>();
  const anchors: GradeAnchor[] = [];
  for (const key of ownKeys) {
    if (typeof key !== "string" || key.trim() !== key || key.length === 0) {
      throw new TypeError("Judge anchors keys must be finite numbers in [0, 1]");
    }
    const measurement = Number(key);
    const normalizedMeasurement = Object.is(measurement, -0) ? 0 : measurement;
    if (!Number.isFinite(normalizedMeasurement) || normalizedMeasurement < 0 || normalizedMeasurement > 1) {
      throw new TypeError("Judge anchors keys must be finite numbers in [0, 1]");
    }
    if (seen.has(normalizedMeasurement)) {
      throw new TypeError(`Judge anchors has duplicate measurement ${normalizedMeasurement}`);
    }
    seen.add(normalizedMeasurement);
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Reflect.getOwnPropertyDescriptor(rawAnchors, key);
    } catch {
      throw new TypeError(`Judge anchors[${key}] cannot be reflected`);
    }
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(`Judge anchors[${key}] must be a data property`);
    }
    anchors.push({
      measurement: normalizedMeasurement,
      description: requiredJudgeText(descriptor.value, `Judge anchors[${key}]`),
    });
  }
  anchors.sort((a, b) => a.measurement - b.measurement);
  if (anchors[0]?.measurement !== 0 || anchors.at(-1)?.measurement !== 1)
    throw new TypeError("Judge anchors must include 0 and 1");
  return anchors;
}

export function judgeRubricAndAnchors(
  rubricValue: unknown,
  anchorsValue?: unknown,
): {
  readonly rubric: string;
  readonly anchors: readonly GradeAnchor[];
} {
  const rubric =
    rubricValue === undefined && anchorsValue !== undefined
      ? DEFAULT_ANCHOR_ONLY_RUBRIC
      : requiredJudgeText(rubricValue, "Judge rubric");
  const rawAnchors = anchorsValue ?? DEFAULT_ANCHORS;
  if (!Array.isArray(rawAnchors)) {
    if (Predicate.isObject(rawAnchors)) {
      return { rubric, anchors: parseAnchorScale(rawAnchors) };
    }
    throw new TypeError("Judge anchors must contain at least 2 entries");
  }
  if (rawAnchors.length < 2) throw new TypeError("Judge anchors must contain at least 2 entries");
  let previous = -1;
  const anchors: GradeAnchor[] = [];
  const anchorKeys = Reflect.ownKeys(rawAnchors);
  if (
    anchorKeys.some(
      (key) =>
        key !== "length" &&
        !(typeof key === "string" && /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < rawAnchors.length),
    )
  ) {
    throw new TypeError("Judge anchors cannot contain custom properties");
  }
  for (let index = 0; index < rawAnchors.length; index += 1) {
    const descriptor = Reflect.getOwnPropertyDescriptor(rawAnchors, String(index));
    if (descriptor === undefined || !("value" in descriptor))
      throw new TypeError(`Judge anchors[${index}] must be a data property`);
    const raw = descriptor.value;
    const anchor = exactDataObject(raw, `Judge anchors[${index}]`, ["measurement", "description"]);
    const measurement = anchor.measurement;
    if (
      typeof measurement !== "number" ||
      !Number.isFinite(measurement) ||
      measurement < 0 ||
      measurement > 1 ||
      measurement <= previous
    )
      throw new TypeError("Judge anchors must be strictly increasing finite measurements in [0, 1]");
    previous = measurement;
    anchors.push({
      measurement,
      description: requiredJudgeText(anchor.description, `Judge anchors[${index}].description`),
    });
  }
  if (anchors[0]?.measurement !== 0 || anchors.at(-1)?.measurement !== 1)
    throw new TypeError("Judge anchors must include 0 and 1");
  return { rubric, anchors: anchors };
}

export function normalizeJudgeCriteria(criteriaValue: unknown): readonly NormalizedJudgeCriterion[] {
  if (!Array.isArray(criteriaValue) || criteriaValue.length < 2) {
    throw new TypeError(
      "Judge criteria must contain at least 2 entries; use defineJudge() or judge() for a single binary criterion",
    );
  }
  const keys = Reflect.ownKeys(criteriaValue);
  if (
    keys.some(
      (key) =>
        key !== "length" &&
        !(typeof key === "string" && /^(?:0|[1-9][0-9]*)$/u.test(key) && Number(key) < criteriaValue.length),
    )
  ) {
    throw new TypeError("Judge criteria cannot contain custom properties");
  }
  const normalized: NormalizedJudgeCriterion[] = [];
  for (let index = 0; index < criteriaValue.length; index += 1) {
    const descriptor = Reflect.getOwnPropertyDescriptor(criteriaValue, String(index));
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(`Judge criteria[${index}] must be a data property`);
    }
    const raw = descriptor.value;
    if (typeof raw === "string") {
      normalized.push({
        point: requiredJudgeText(raw, `Judge criteria[${index}]`),
        weight: 1,
      });
      continue;
    }
    const entry = exactDataObject(raw, `Judge criteria[${index}]`, ["point", "weight"]);
    const point = requiredJudgeText(entry.point, `Judge criteria[${index}].point`);
    const weight =
      entry.weight === undefined ? 1 : positiveFiniteNumber(entry.weight, `Judge criteria[${index}].weight`);
    normalized.push({ point, weight });
  }
  return normalized;
}

export function judgeMaterialBudget(value: unknown): number | undefined {
  return value === undefined ? undefined : positiveInteger(value, "Judge maxMaterialBytes");
}
