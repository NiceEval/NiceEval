import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { LINT_RULES, LINT_RULE_IDS, lintProject } from "../../packages/niceeval/src/lint/public.ts";

const RULE = "taste/dynamic-agent-judge-instructions";
const tempDirs: string[] = [];

async function createTempProject(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "niceeval-dynamic-agent-judge-"));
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

function hitLines(source: string): number[] {
  return source.split("\n").flatMap((line, index) => (line.includes("// hit") ? [index + 1] : []));
}

async function lintOne(file: string, source: string) {
  const cwd = await createTempProject({ [file]: source });
  const result = await lintProject({ cwd, rules: [RULE] });
  return result.diagnostics.filter((d) => d.ruleId === RULE);
}

// @feature docs/feature/lint/README.md#static-rules-determinism
describe("taste/dynamic-agent-judge-instructions", () => {
  test("is registered in the lint rule catalog with warning severity and T-38", () => {
    expect(LINT_RULE_IDS).toContain(RULE);
    const meta = LINT_RULES.find((rule) => rule.id === RULE);
    expect(meta).toBeDefined();
    expect(meta!.defaultSeverity).toBe("warning");
    expect(meta!.tasteRef).toBe("T-38");
  });

  test("reports dynamic interpolation in defineJudgeAgent() and any call-site reviewer(..., { instructions })", async () => {
    const source = `import { defineScoreEval } from "niceeval";
import { defineJudgeAgent } from "niceeval/expect";
import { evidenceDiscipline } from "../shared/discipline.ts";
import { auditAgent, codeReviewer } from "../shared/judges.ts";

const localReviewer = defineJudgeAgent({
  instructions: \`You are a code reviewer.\n\${evidenceDiscipline}\`,
});

function buildDynamicReviewer(topic: string) {
  return defineJudgeAgent({
    instructions: \`Review \${topic}\`, // hit
  });
}

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("fix the bug");
    const baselineCommit = (await t.sandbox.runCommandOrThrow("git", ["rev-parse", "HEAD"])).stdout.trim();

    const r1 = defineJudgeAgent({
      instructions: \`Review commit \${baselineCommit} and reply \${turn.reply}\`, // hit
    })(turn);
    r1.judge("Bug is fixed.").score(5);

    const r2 = defineJudgeAgent("Review output: " + turn.reply)(t); // hit
    r2.judge("Output is sound.").score(5);

    const dynamicPrompt = \`Check \${baselineCommit}\`;
    const r3 = defineJudgeAgent({
      instructions: dynamicPrompt, // hit
    })(t);
    r3.judge("Audit passes.").score(5);

    const r4 = defineJudgeAgent({
      instructions: turn.status === "completed" ? "Check completed" : "Check partial", // hit
    })(turn);
    r4.judge("Status matches.").score(5);

    const r5 = defineJudgeAgent({
      instructions: ["Review", turn.reply].join("\\n"), // hit
    })(t);
    r5.judge("Joined check.").score(5);

    // Call-site options.instructions is always reported, even when static or cast with as any.
    const r6 = localReviewer(turn, {
      instructions: "Static call-site override", // hit
    } as any);
    r6.judge("Call-site static.").score(5);

    const r7 = codeReviewer(t, {
      instructions: \`Review \${turn.reply}\`, // hit
    } as never);
    r7.judge("Call-site dynamic.").score(5);

    void buildDynamicReviewer;
    void auditAgent;
  },
});
`;
    const diagnostics = await lintOne("evals/dynamic-judge.eval.ts", source);
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
    expect(diagnostics.every((d) => d.severity === "warning" && d.tasteRef === "T-38")).toBe(true);
    expect(diagnostics[0]!.suggestion).toContain("context");
    expect(diagnostics[0]!.suggestion).toContain("system prompt");
    expect(diagnostics.at(-2)!.message).toContain("not supported");
    expect(diagnostics.at(-2)!.suggestion).toContain("defineJudgeAgent()");
    expect(diagnostics.at(-2)!.suggestion).toContain("context");
  });

  test("ignores static defineJudgeAgent() definitions, static interpolations, fanout rows, and context-only reviewer calls", async () => {
    const source = `import { defineScoreEval } from "niceeval";
import { defineJudgeAgent } from "niceeval/expect";
import { evidenceDiscipline, TARGET_APP_ENV_PATH } from "../shared/discipline.ts";
import { codeReviewer } from "../shared/judges.ts";

const TARGET_EVAL = "evals/demo.eval.ts";
const localReviewer = defineJudgeAgent({
  instructions: \`Static reviewer.\n\${evidenceDiscipline}\`,
});

const CASES = [{ id: "a", label: "case A" }] as const;

export default Object.fromEntries(
  CASES.map((row) => [
    row.id,
    defineScoreEval({
      async test(t) {
        const turn = await t.send("go");
        const baselineCommit = (await t.sandbox.runCommandOrThrow("git", ["rev-parse", "HEAD"])).stdout.trim();
        const staticIntro = "Static review intro.";
        const composedIntro = \`\${staticIntro} Env: \${TARGET_APP_ENV_PATH}\`;
        const joinedIntro = [staticIntro, "Focus on diff."].join("\\n");

        const r1 = localReviewer(turn, {
          context: { baselineCommit },
        });
        r1.judge("Diff is clean.").score(5);

        const r2 = defineJudgeAgent({
          instructions: \`Review \${TARGET_EVAL} for \${row.label}. \${composedIntro}\`,
        })(t, {
          context: { reply: turn.reply },
        });
        r2.judge("Matches rubric.").score(5);

        const r3 = defineJudgeAgent("Part 1. " + "Part 2. " + TARGET_EVAL)(t);
        r3.judge("Static concat.").score(5);

        const r4 = defineJudgeAgent({ instructions: joinedIntro })(t);
        r4.judge("Static join.").score(5);

        const r5 = codeReviewer(turn, { context: { baselineCommit } });
        r5.judge("Context only.").score(5);

        const user = t.user(\`Dynamic user prompt with \${baselineCommit}\`);
        void user;
      },
    }),
  ]),
);
`;
    expect(await lintOne("evals/clean-judge.eval.ts", source)).toEqual([]);
  });

  test("honours next-line suppression on defineJudgeAgent and reviewer calls", async () => {
    const source = `import { defineScoreEval } from "niceeval";
import { defineJudgeAgent } from "niceeval/expect";
import { codeReviewer } from "../shared/judges.ts";

export default defineScoreEval({
  async test(t) {
    const turn = await t.send("go");
    const r1 = defineJudgeAgent({
      // niceeval-lint-disable-next-line taste/dynamic-agent-judge-instructions -- reviewed safe ID
      instructions: \`Review \${turn.id}\`,
    })(t);
    r1.judge("ok").score(1);

    // niceeval-lint-disable-next-line taste/dynamic-agent-judge-instructions -- reviewed call-level suppression
    const r2 = codeReviewer(t, {
      instructions: "Legacy call",
    } as any);
    r2.judge("ok").score(1);

    const r3 = defineJudgeAgent({
      instructions: \`Review \${turn.reply}\`, // hit
    })(t);
    r3.judge("ok").score(1);
  },
});
`;
    const diagnostics = await lintOne("evals/suppressed-judge.eval.ts", source);
    expect(diagnostics.map((d) => d.line)).toEqual(hitLines(source));
  });
});
