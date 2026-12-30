import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { LINT_RULES, LINT_RULE_IDS, lintProject } from "../../packages/niceeval/src/lint/public.ts";

const tempDirs: string[] = [];

async function createTempProject(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "niceeval-observed-subject-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/** Lines (1-based) of `// hit` markers in an eval source, in order. */
function hitLines(source: string): number[] {
  return source.split("\n").flatMap((line, index) => (line.includes("// hit") ? [index + 1] : []));
}

async function lintOne(file: string, source: string, rule: string) {
  const cwd = await createTempProject({ [file]: source });
  const result = await lintProject({ cwd, rules: [rule] });
  return result.diagnostics.filter((d) => d.ruleId === rule);
}

// @feature docs/feature/lint/README.md#static-rules-determinism
describe("taste/boolean-collapsed-check on local constants", () => {
  test("has error defaultSeverity in catalog", () => {
    const meta = LINT_RULES.find((rule) => rule.id === "taste/boolean-collapsed-check");
    expect(meta?.defaultSeverity).toBe("error");
    expect(meta?.tasteRef).toBe("T-9");
  });

  test("reports a local const that collapses a comparison or predicate and is matched against a boolean", async () => {
    const source = `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    const ok = turn.exitCode === 0;
    t.check(ok, equals(true)); // hit
    const mentioned = turn.reply.includes("Paris") && turn.reply.length > 0;
    t.check(mentioned, equals(true)); // hit
    const usedSearch = turn.toolCalls.some((c) => c.name === "search");
    t.check(usedSearch, equals(false)); // hit
    const seen = new Set(turn.files).has("a.ts");
    t.check(seen, equals(false)); // hit
    const empty = !turn.reply;
    t.check(empty, equals(false)); // hit
    const matches = /done/u.test(turn.reply);
    if (turn.ok) {
      t.check(matches, equals(true)); // hit
    }
    const prefix = turn.reply.startsWith("OK");
    await t.require(prefix, equals(true)); // hit
  },
});
`;
    const diagnostics = await lintOne("evals/collapsed.eval.ts", source, "taste/boolean-collapsed-check");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
    expect(diagnostics[0]!.message).toContain('local "ok" (line 7)');
    expect(diagnostics.every((d) => d.severity === "error" && d.tasteRef === "T-9")).toBe(true);
  });

  test("ignores genuine boolean fields, awaited facts, ?? fallbacks, shadowed names, and non-boolean matchers", async () => {
    const source = `import { defineEval } from "niceeval";
import { equals, greaterThan } from "niceeval/expect";

const ok = 1 === 1;

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    const done = turn.state.done;
    t.check(done, equals(true));
    const exists = await t.sandbox.pathExists("out.txt");
    t.check(exists, equals(true));
    const used = turn.toolCalls?.some((c) => c.name === "x") ?? false;
    t.check(used, equals(true));
    const enabled = turn.config && turn.config.enabled;
    t.check(enabled, equals(true));
    let changed = turn.count > 0;
    t.check(changed, equals(true));
    const count = turn.items.length > 0;
    t.check(count, greaterThan(0));
    [turn].forEach((ok) => {
      t.check(ok, equals(true));
    });
    {
      const ok = turn.flag;
      t.check(ok, equals(true));
    }
    function inner(ok: boolean) {
      t.check(ok, equals(true));
    }
    inner(turn.flag);
  },
});
`;
    expect(await lintOne("evals/clean.eval.ts", source, "taste/boolean-collapsed-check")).toEqual([]);
  });

  test("honours a next-line suppression for the rule", async () => {
    const source = `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    const ok = turn.exitCode === 0;
    // niceeval-lint-disable-next-line taste/boolean-collapsed-check -- exit code is the only signal
    t.check(ok, equals(true));
    t.check(ok, equals(true)); // hit
  },
});
`;
    const diagnostics = await lintOne("evals/suppressed.eval.ts", source, "taste/boolean-collapsed-check");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
  });
});

// @feature docs/feature/lint/README.md#static-rules-determinism
describe("taste/boolean-collapsed-check on boolean arrays, t.score ratios, and defineScoreMatch", () => {
  test("reports boolean arrays collapsed from comparisons, predicates, local consts, and local predicate helpers", async () => {
    const source = `import { defineScoreEval } from "niceeval";
import { countWhere, equals, every } from "niceeval/expect";
import { processRatio } from "../shared/scoring.ts";
import { receiptAnswerMatches } from "./shared.ts";

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("go");
    const cleanHygiene = turn.leaks.length === 0 && turn.doubleBullets.length === 0;
    const keepsCaption = /Figure\\s+1/u.test(turn.reply);
    t.check([cleanHygiene, keepsCaption], processRatio("hygiene")).score(10); // hit

    t.check([turn.status === "completed", turn.reply.includes("done")], every(equals(true))).score(5); // hit
    await t.require([!turn.error, turn.count > 0], every(equals(true))); // hit
    t.check([turn.a === 1, turn.b === 2], equals([true, true])).score(5); // hit
    t.check([receiptAnswerMatches(turn), turn.status === "completed"], every(equals(true))).score(5); // hit
    t.check([turn.a === 1, turn.b === 2], countWhere(equals(true), equals(2))).score(5); // hit

    const isUnchanged = (cur: typeof turn) => cur.id === "1" && cur.status === "completed";
    t.check([isUnchanged(turn), JSON.stringify(turn.after) === JSON.stringify(turn.before)], processRatio("boundary")).score(10); // hit

    const checks = [turn.code === 0, turn.reply.startsWith("OK")];
    t.check(checks, processRatio("localConstArray")).score(5); // hit
  },
});
`;
    const diagnostics = await lintOne("evals/bool-array.eval.ts", source, "taste/boolean-collapsed-check");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
    expect(diagnostics.every((d) => d.severity === "error" && d.tasteRef === "T-9")).toBe(true);
    expect(diagnostics[diagnostics.length - 1]!.message).toContain('local "checks"');
  });

  test("reports boolean-array ratio expressions passed to t.score(ratio, { weight }) while ignoring domain ratios", async () => {
    const source = `import { defineScoreEval } from "niceeval";

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("go");
    const checks = [turn.code === 0, turn.reply.includes("ok")];
    t.score(checks.filter(Boolean).length / checks.length, { weight: 10 }); // hit

    t.score([turn.a === 1, turn.b === 2].filter(Boolean).length / 2, { weight: 5 }); // hit

    const passed = checks.filter((x) => x === true).length;
    const ratio = passed / checks.length;
    t.score(ratio, { weight: 8 }); // hit

    const typedChecks: boolean[] = [];
    typedChecks.push(turn.flagA);
    typedChecks.push(turn.flagB);
    t.score(typedChecks.length === 0 ? 1 : typedChecks.filter(Boolean).length / typedChecks.length, { weight: 10 }); // hit

    // Domain ratios must not fire:
    const refs: { valid: boolean }[] = turn.refs;
    t.score(refs.filter((r) => r.valid).length / refs.length, { weight: 10 });
    const values: (string | null)[] = turn.values;
    t.score(values.filter(Boolean).length / values.length, { weight: 10 });
    t.score(turn.precision, { weight: 10 });
  },
});
`;
    const diagnostics = await lintOne("evals/bool-array-score.eval.ts", source, "taste/boolean-collapsed-check");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
    expect(diagnostics.every((d) => d.severity === "error" && d.tasteRef === "T-9")).toBe(true);
  });

  test("ignores literal test arrays, object/string/number arrays, genuine boolean fields, and awaited facts", async () => {
    const source = `import { defineScoreEval } from "niceeval";
import { countWhere, equals, every, some } from "niceeval/expect";
import { customMatcher } from "../shared/scoring.ts";

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("go");
    t.check([true, false], equals([true, false])).score(5);
    t.check([1, 2, 3], equals([1, 2, 3])).score(5);
    t.check(["a", "b"], some(equals("a"))).score(5);
    t.check([{ done: true }, { done: false }], countWhere(equals({ done: true }), equals(1))).score(5);
    t.check([turn.reply, "fallback"], some(equals("ok"))).score(5);
    t.check([turn.flagA, turn.flagB], every(equals(true))).score(5);
    t.check([await t.sandbox.pathExists("a.txt"), await t.sandbox.pathExists("b.txt")], every(equals(true))).score(5);
    const mutable = [turn.a === 1, turn.b === 2];
    mutable.push(true);
    t.check(mutable, customMatcher()).score(5);
    t.check([turn.a === 1, "label"], customMatcher()).score(5);
  },
});
`;
    expect(await lintOne("evals/clean-arrays.eval.ts", source, "taste/boolean-collapsed-check")).toEqual([]);
  });

  test("reports defineScoreMatch folding boolean arrays into ratios in both helper and eval files", async () => {
    const helperSource = `import { defineScoreMatch } from "niceeval/expect";

export function processRatio(name: string) {
  return defineScoreMatch<readonly boolean[]>({
    name,
    score(checks) {
      if (checks.length === 0) return 1;
      return checks.filter(Boolean).length / checks.length; // hit
    },
  });
}

export function deliveryScore() {
  return defineScoreMatch<{ state: string; published: boolean; blocks: unknown[] }>({
    name: "deliveryScore",
    score(res) {
      const checks = [
        res.state === "done",
        res.published,
        res.blocks.length > 0,
      ];
      return checks.filter(Boolean).length / checks.length; // hit
    },
  });
}

export function untypedRatio() {
  return defineScoreMatch({
    name: "untypedRatio",
    score(items) {
      return items.filter((x) => x === true).length / items.length; // hit
    },
  });
}

// Clean domain-object matchers must not fire:
export function citationScore() {
  return defineScoreMatch<readonly { valid: boolean }[]>({
    name: "citationScore",
    score(refs) {
      if (refs.length === 0) return 0;
      return refs.filter((ref) => ref.valid).length / refs.length;
    },
  });
}

export function nonEmptyStringRatio() {
  return defineScoreMatch<readonly (string | null)[]>({
    name: "nonEmptyStringRatio",
    score(values) {
      if (values.length === 0) return 0;
      return values.filter(Boolean).length / values.length;
    },
  });
}
`;
    const helperDiags = await lintOne("evals/shared/scoring.ts", helperSource, "taste/boolean-collapsed-check");
    expect(helperDiags.map((d) => d.line)).toEqual(hitLines(helperSource));

    const evalSource = `import { defineScoreEval } from "niceeval";
import { defineScoreMatch } from "niceeval/expect";

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("go");
    t.check(
      turn,
      defineScoreMatch<{ ok: boolean; reply: string }>({
        name: "inlineFold",
        score(res) {
          const checks = [res.reply.length > 0, res.reply.includes("ok")];
          return checks.filter(Boolean).length / checks.length; // hit
        },
      }),
    ).score(10);
    t.check(
      0.75,
      defineScoreMatch<number>({
        name: "clampedRatio",
        score: (ratio) => Math.max(0, Math.min(1, ratio)),
      }),
    ).score(5);
  },
});
`;
    const evalDiags = await lintOne("evals/inline-score-match.eval.ts", evalSource, "taste/boolean-collapsed-check");
    expect(evalDiags.map((d) => d.line)).toEqual(hitLines(evalSource));
  });

  test("honours next-line suppressions on boolean arrays and defineScoreMatch", async () => {
    const source = `import { defineScoreEval } from "niceeval";
import { defineScoreMatch, equals, every } from "niceeval/expect";
import { processRatio } from "../shared/scoring.ts";

// niceeval-lint-disable-next-line taste/boolean-collapsed-check -- intentional aggregate metric
const ratio = defineScoreMatch<readonly boolean[]>({
  name: "ratio",
  score(checks) {
    return checks.filter(Boolean).length / checks.length;
  },
});

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("go");
    // niceeval-lint-disable-next-line taste/boolean-collapsed-check -- reviewed composite score
    t.check([turn.a === 1, turn.b === 2], processRatio("ok")).score(5);
    t.check([turn.a === 1, turn.b === 2], every(equals(true))).score(5); // hit
    void ratio;
  },
});
`;
    const diagnostics = await lintOne("evals/suppressed-arrays.eval.ts", source, "taste/boolean-collapsed-check");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
  });
});

// @feature docs/feature/lint/README.md#static-rules-determinism
describe("taste/constant-subject", () => {
  test("is a built-in rule", () => {
    expect(LINT_RULE_IDS).toContain("taste/constant-subject");
  });

  test("reports static literal arrays and their spreads used as the checked subject", async () => {
    const source = `import { defineEval } from "niceeval";
import { countWhere, equals, every, some } from "niceeval/expect";

const REQUIRED_TOOLS = ["search", "fetch"] as const;
export const EXTRA = [...REQUIRED_TOOLS, "summarize"];
const CASES = [{ id: "a", points: 1 }, { id: "b", points: 2 }];

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    const called = turn.toolCalls.map((c) => c.name);
    t.check(REQUIRED_TOOLS, countWhere((name) => called.includes(name), equals(2))); // hit
    t.check([...REQUIRED_TOOLS], every(equals("search"))); // hit
    t.check(EXTRA, some(equals("fetch"))); // hit
    t.check(CASES, countWhere(equals({ id: "a" }), equals(1))); // hit
    t.check([...EXTRA, "extra"], some(equals(turn.reply))); // hit
  },
});
`;
    const diagnostics = await lintOne("evals/constant.eval.ts", source, "taste/constant-subject");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
    expect(diagnostics[0]!.message).toContain('"REQUIRED_TOOLS" is a static array literal declared on line 4');
    expect(diagnostics.every((d) => d.severity === "warning" && d.tasteRef === "T-9")).toBe(true);
  });

  test("ignores observed collections, mutated or shadowed arrays, dynamic elements, and matcher-side constants", async () => {
    const source = `import { defineEval } from "niceeval";
import { countWhere, equals, includes, some } from "niceeval/expect";

const REQUIRED = ["search", "fetch"] as const;
const LOG = ["start", "end"];
LOG.push("more");
const EMPTY: string[] = [];

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    const called = turn.toolCalls.map((c) => c.name);
    t.check(called, countWhere((name) => REQUIRED.includes(name), equals(2)));
    t.check(turn.toolCalls, some(equals(REQUIRED[0])));
    t.check(LOG, some(equals("start")));
    t.check(EMPTY, countWhere(equals("x"), equals(0)));
    t.check([turn.reply, "fallback"], some(includes("ok")));
    t.check([...called, ...REQUIRED], countWhere(equals("search"), equals(2)));
    const REQUIRED_LOCAL = turn.files;
    t.check(REQUIRED_LOCAL, some(equals("a.ts")));
    for (const REQUIRED of [turn.files]) {
      t.check(REQUIRED, some(equals("a.ts")));
    }
    t.check(REQUIRED, matcherFromSomewhere);
    const items = [{ done: true }];
    t.check(items, countWhere(equals({ done: true }), equals(1)));
    t.check(["x", "y"], some(equals(turn.reply)));
  },
});
`;
    expect(await lintOne("evals/clean.eval.ts", source, "taste/constant-subject")).toEqual([]);
  });

  test("honours a next-line suppression for the rule", async () => {
    const source = `import { defineEval } from "niceeval";
import { countWhere, equals } from "niceeval/expect";

const REQUIRED = ["search", "fetch"];

export default defineEval({
  async test(t) {
    // niceeval-lint-disable-next-line taste/constant-subject -- reviewed fixture
    t.check(REQUIRED, countWhere(equals("search"), equals(1)));
    t.check(REQUIRED, countWhere(equals("fetch"), equals(1))); // hit
  },
});
`;
    const diagnostics = await lintOne("evals/suppressed.eval.ts", source, "taste/constant-subject");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
  });
});

// @feature docs/feature/lint/README.md#static-rules-determinism
describe("taste/hidden-assertion-helper with .check() and .require()", () => {
  test("reports helper modules that register checks with NiceEval Matches", async () => {
    const source = `import { equals, isDefined } from "niceeval/expect";
import * as expect from "niceeval/expect";
import { factuality } from "niceeval/judge";

export function checkReply(t: any, reply: string) {
  t.check(reply, equals("ok")); // hit
}

export async function requireFile(t: any) {
  await t.require(await t.sandbox.readText("out.txt"), isDefined()); // hit
}

export const checkFacts = (session: any, reply: string) => session.check(reply, factuality()); // hit
export const checkNs = (t: any, value: number) => t.check(value, expect.atLeast(1)); // hit
`;
    const diagnostics = await lintOne("evals/shared/checks.ts", source, "taste/hidden-assertion-helper");
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
    expect(diagnostics[0]!.message).toBe("Helper file registers .check(value, match) outside an eval entry.");
  });

  test("ignores non-NiceEval check methods, adapter assertions factories, eval files, and suppressed lines", async () => {
    const helper = `import { defineAdapter } from "niceeval/adapter";
import { equals } from "niceeval/expect";
import { z } from "zod";

export function validate(schema: any, value: unknown) {
  return schema.check(value, z.string());
}

export function readCount(app: any) {
  return app.items().length;
}

export const adapter = defineAdapter({
  name: "demo",
  assertions(api: any) {
    return {
      ok(value: string) {
        return api.check(value, equals("ok"));
      },
    };
  },
});

export function suppressed(t: any, reply: string) {
  // niceeval-lint-disable-next-line taste/hidden-assertion-helper -- shared smoke gate
  t.check(reply, equals("ok"));
}
`;
    const evalSource = `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

function expectOk(t: any, reply: string) {
  t.check(reply, equals("ok"));
}

export default defineEval({
  async test(t) {
    const turn = await t.send("go");
    expectOk(t, turn.reply);
  },
});
`;
    const cwd = await createTempProject({ "adapter/demo.ts": helper, "evals/local-helper.eval.ts": evalSource });
    const result = await lintProject({ cwd, rules: ["taste/hidden-assertion-helper"] });
    expect(result.diagnostics).toEqual([]);
  });
});
