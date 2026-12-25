// Type-only consumer contracts, checked by package typecheck and excluded from runtime Unit collection.
import { Effect } from "effect";
import { expectTypeOf } from "vitest";
import type { ScoreFunction } from "./api.ts";
import { defineScoreMatch, type ScoreMatchContext } from "./match.ts";

declare const limits: {};
declare const score: ScoreFunction;

// @feature docs/feature/assertions/library/custom-assertions.md
defineScoreMatch({
  name: "clarity",
  version: "1",
  config: null,
  llm: limits,
  score: (value: string, context) => {
    expectTypeOf(context).toEqualTypeOf<ScoreMatchContext>();
    return Effect.succeed({ state: "unavailable", reason: value });
  },
});
defineScoreMatch({ name: "length", score: (value: string) => value.length });
// @ts-expect-error A plain score function receives no context.
defineScoreMatch({ name: "length", score: (value: string, context) => value.length });

// @feature docs/feature/assertions/library/score-points.md
score({ state: "unavailable", reason: "no samples" }, { weight: 1 });
// @ts-expect-error A known value must say its unit and where it came from.
score({ state: "exact", value: 1 }, { weight: 1 });
