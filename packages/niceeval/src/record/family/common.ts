import * as Schema from "effect/Schema";

export const NonNegativeSafeIntegerSchema = Schema.Number.pipe(
  Schema.check(
    Schema.makeFilter((value) => Number.isSafeInteger(value) && value >= 0, {
      identifier: "RecordNonNegativeSafeInteger",
      description: "a non-negative JSON-safe integer",
    }),
  ),
);

export const PositiveSafeIntegerSchema = Schema.Number.pipe(
  Schema.check(
    Schema.makeFilter((value) => Number.isSafeInteger(value) && value > 0, {
      identifier: "RecordPositiveSafeInteger",
      description: "a positive JSON-safe integer",
    }),
  ),
);

export const FiniteNonNegativeNumberSchema = Schema.Number.pipe(
  Schema.check(
    Schema.makeFilter((value) => Number.isFinite(value) && value >= 0, {
      identifier: "RecordFiniteNonNegativeNumber",
      description: "a finite non-negative JSON number",
    }),
  ),
);

export const SafeTextSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value), {
      identifier: "RecordSafeText",
      description: "text without NUL or unsafe control characters",
    }),
  ),
);

export const SafeIdentifierSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value), {
      identifier: "RecordSafeIdentifier",
      description: "a bounded ASCII identifier",
    }),
  ),
);

export const MediaTypeSchema = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (value) =>
        value.length > 0 &&
        value.length <= 255 &&
        /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:;[!#$%&'*+.^_`|~0-9A-Za-z-]+=[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/.test(
          value,
        ),
      {
        identifier: "RecordMediaType",
        description: "a bounded MIME media type without free-form parameters",
      },
    ),
  ),
);

export const CollectionLimitationSchema = Schema.Union([
  Schema.Struct({
    code: Schema.Literals(["capture-failed", "capture-interrupted"]),
    stage: SafeIdentifierSchema,
  }),
  Schema.Struct({
    code: Schema.Literals(["collection-cap-reached", "unsupported-input"]),
    omittedAtLeast: PositiveSafeIntegerSchema,
  }),
]);

export const EmptyArraySchema = Schema.Tuple([]).pipe(
  Schema.check(
    Schema.makeFilter((values): values is readonly [] => values.length === 0, {
      identifier: "RecordEmptyArray",
      description: "an exact empty array",
    }),
  ),
);

export const CollectionStateSchema = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("complete"),
    limitations: EmptyArraySchema,
  }),
  Schema.Struct({
    state: Schema.Literal("partial"),
    limitations: Schema.NonEmptyArray(CollectionLimitationSchema),
  }),
]);

export function isCanonicalIdentitySequence(values: readonly string[]): boolean {
  let previous: string | undefined;
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value) || (previous !== undefined && previous >= value)) return false;
    seen.add(value);
    previous = value;
  }
  return true;
}
