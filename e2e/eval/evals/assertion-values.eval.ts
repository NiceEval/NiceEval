import { defineEval } from "niceeval";
import {
  and,
  defineScoreMatch,
  equals,
  includes,
  isDefined,
  jsonMatch,
  matches,
  not,
  or,
  pattern,
  satisfies,
} from "niceeval/expect";

const valueDataSchema = {
  "~standard": {
    version: 1,
    vendor: "niceeval-e2e",
    validate(value: unknown) {
      if (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        "fixture" in value &&
        value.fixture === "assertion-values"
      ) {
        return { value };
      }

      return {
        issues: [{ message: "fixture must equal assertion-values", path: ["fixture"] }],
      };
    },
  },
} as const;

export default defineEval({
  description: "确定性回复上的值 Match 与已登记 Assertion",
  async test(t) {
    const turn = await t.send("assertion/values");
    await turn.succeeded().require();
    if ("message" in turn || "o11y" in t) throw new Error("Retired author aliases must be absent");
    if (t.observability === undefined) throw new Error("Observability summary must be available");

    await t.group("值 matcher", async () => {
      turn.usedNoTools();
      t.check(turn.data, equals({ fixture: "assertion-values", ok: true }));
      t.check(turn.data, matches(valueDataSchema));
      t.check(turn.reply, includes("assertion-values-marker"));
      t.check(turn.reply, not(includes("forbidden-marker")));
      t.check(turn.reply, pattern(/assertion-values-marker/u));
      t.check(turn.reply, and(includes("assertion-values-marker"), not(includes("forbidden-marker"))));
      t.check(turn.reply, or(includes("missing-alternative"), includes("assertion-values-marker")));
      t.check(turn.data!, jsonMatch({ fixture: "assertion-values", ok: true }));
      t.check("// ignored\nconst live = true", includes("const live", { stripComments: true }));
      t.check("// forbidden\nconst live = true", not(includes("forbidden", { stripComments: true })));
      t.check(
        ["a", "b"],
        satisfies("two values", (value) => Array.isArray(value) && value.length === 2),
      );
      t.check(
        "custom-value",
        satisfies<string>("custom value matcher", (value) => value === "custom-value"),
      );
      t.check(turn.data, isDefined("fixture data"));
      t.check(true, equals(true)).label("explicit true");
      t.check(false, equals(false)).label("explicit false");
      t.check(
        { one: { two: { three: { four: { five: { six: { seven: { eight: { nine: true } } } } } } } } },
        isDefined("deep fixture data"),
      );
      t.check(
        4,
        defineScoreMatch({
          name: "even fixture",
          score: (value) => (value === 4 ? 1 : 0),
        }),
      ).gate(1);
      await t.check(turn.data, isDefined("required fixture data")).require();
    });
  },
});
