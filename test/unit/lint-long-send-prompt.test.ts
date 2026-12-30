import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, test } from "vitest";
import { LONG_SEND_PROMPT_LIMIT, countPromptUnits } from "../../packages/niceeval/src/lint/long-send-prompt.ts";
import { LINT_RULES, lintProject } from "../../packages/niceeval/src/lint/public.ts";

const tempDirs: string[] = [];

async function createTempProject(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "niceeval-long-prompt-"));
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

describe("countPromptUnits", () => {
  test("ignores empty input, whitespace, and ASCII/CJK punctuation", () => {
    expect(countPromptUnits("")).toBe(0);
    expect(countPromptUnits("   \t\n  ")).toBe(0);
    expect(countPromptUnits("，。！？；：「」【】（）—….,!?;:-")).toBe(0);
  });

  test("counts pure English words identically to word count", () => {
    expect(LONG_SEND_PROMPT_LIMIT).toBe(15);
    expect(
      countPromptUnits(
        "Don't break user_id or order-item while checking all ten remaining English words right here today!",
      ),
    ).toBe(15);
    expect(
      countPromptUnits(
        "Please inspect this repository and write a complete evaluation suite with detailed scoring criteria for release.",
      ),
    ).toBe(16);
  });

  test("counts CJK characters at word density Math.ceil(cjkCount / 2)", () => {
    expect(countPromptUnits("查")).toBe(1);
    expect(countPromptUnits("查询")).toBe(1);
    expect(countPromptUnits("查天气")).toBe(2);
    expect(countPromptUnits("字".repeat(29))).toBe(15);
    expect(countPromptUnits("字".repeat(30))).toBe(15);
    expect(countPromptUnits("字".repeat(31))).toBe(16);
    expect(countPromptUnits("字".repeat(32))).toBe(16);

    // 30 CJK chars with punctuation passes; 31 CJK chars warns
    expect(countPromptUnits("查询台北当前天气，顺便确认明天早晚温差和降雨概率，温度使用摄氏度。")).toBe(15);
    expect(countPromptUnits("查询台北当前天气，顺便确认明天早晚温差和降雨概率，温度请使用摄氏度。")).toBe(16);

    // Hiragana, Katakana, and Hangul follow the same CJK word-density formula
    expect(countPromptUnits("あ".repeat(30))).toBe(15);
    expect(countPromptUnits("あ".repeat(31))).toBe(16);
    expect(countPromptUnits("ア".repeat(30))).toBe(15);
    expect(countPromptUnits("ア".repeat(31))).toBe(16);
    expect(countPromptUnits("한".repeat(30))).toBe(15);
    expect(countPromptUnits("한".repeat(31))).toBe(16);
  });

  test("counts mixed Chinese and English prompts accurately", () => {
    // 23 CJK chars -> 12 units + 1 English word = 13 <= 15
    expect(countPromptUnits("帮我建下周周报，目标写休假放松和远程跟进 Atlas 首周数据。")).toBe(13);
    // 24 CJK chars -> 12 units + 1 English word = 13 <= 15
    expect(countPromptUnits("帮我新建下周周报，目标写休假放松和远程跟进 Atlas 首周数据。")).toBe(13);
    // Adjacent CJK and alphanumeric words without spaces stay separated
    expect(countPromptUnits("帮我查2026年Q1数据")).toBe(5);
    // Exact boundary: 26 CJK (13) + 2 English = 15; 27 CJK (14) + 2 English = 16
    expect(countPromptUnits(`${"字".repeat(26)} Atlas NiceEval`)).toBe(15);
    expect(countPromptUnits(`${"字".repeat(27)} Atlas NiceEval`)).toBe(16);
    expect(countPromptUnits(`${"字".repeat(28)} Atlas NiceEval`)).toBe(16);
  });

  test("satisfies exact Math.ceil(cjkCount / 2) + nonCjkWords formula across combinations", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 60 }), fc.integer({ min: 0, max: 30 }), (cjkLen, enWords) => {
        const cjkPart = "汉".repeat(cjkLen);
        const enPart = Array.from({ length: enWords }, (_, i) => `word${i}`).join(" ");
        const prompt = `${cjkPart}，${enPart}。`;
        expect(countPromptUnits(prompt)).toBe(Math.ceil(cjkLen / 2) + enWords);
      }),
      { numRuns: 100 },
    );
  });
});

describe("taste/long-send-prompt lint behavior", () => {
  test("catalog summary documents word-equivalent unit limit", () => {
    const meta = LINT_RULES.find((rule) => rule.id === "taste/long-send-prompt");
    expect(meta).toBeDefined();
    expect(meta!.summary).toContain("~15 words / ~30 CJK chars");
  });

  test("accepts natural Chinese and mixed prompts within 15 word-equivalent units and flags oversized prompts", async () => {
    const cwd = await createTempProject({
      "package.json": JSON.stringify({ name: "long-send-prompt-unit", private: true, type: "module" }),
      "evals/ok.eval.ts": `import { defineEval } from "niceeval";
export default defineEval({
  async test(t) {
    // Pure English: 15 words
    await t.send("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen");
    // Pure Chinese: 24 chars (12 units) and 30 chars (15 units)
    await t.send("帮我把本周所有未完成任务整理成一份简短清单并标出优先级。");
    await t.send("查询台北当前天气，顺便确认明天早晚温差和降雨概率，温度使用摄氏度。");
    // Mixed Chinese + English: 23 CJK (12) + 1 English = 13 <= 15
    await t.send("帮我建下周周报，目标写休假放松和远程跟进 Atlas 首周数据。");
    // Template literal splitting 30 CJK chars across two odd-length static segments (3 + 27 = 30 -> 15 units)
    await t.send(\`查一下\${t.model}昨天和今天的日志，确认有没有报错记录，整理异常项和排查建议。\`);
    t.succeeded();
  },
});
`,
      "evals/too-long.eval.ts": `import { defineEval } from "niceeval";
export default defineEval({
  async test(t) {
    // Pure English: 16 words
    await t.send("one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen");
    // Pure Chinese: 31 CJK chars (16 units)
    await t.send("查询台北当前天气，顺便确认明天早晚温差和降雨概率，温度请使用摄氏度。");
    // Long Chinese spec prompt: 50 CJK chars (25 units)
    await t.send("请先完整阅读当前仓库源码和历史变更记录，然后重写所有适配器接口、补充全部单元测试并输出详细的性能分析报告。");
    // Mixed Chinese + English: 37 CJK (19) + 2 English = 21 units
    await t.send("帮我给 Atlas 和 NiceEval 补全全部测试用例，顺便检查所有配置文件并整理一份详细的发布前核对清单。");
    // Template literal splitting 31 CJK chars across static segments (3 + 28 = 31 -> 16 units)
    await t.send(\`查一下\${t.model}昨天和今天的日志，帮我确认报错记录，顺便整理异常项和排查建议。\`);
    t.succeeded();
  },
});
`,
    });

    const result = await lintProject({ cwd, rules: ["taste/long-send-prompt"] });
    const okHits = result.diagnostics.filter((d) => d.file === "evals/ok.eval.ts");
    expect(okHits).toEqual([]);

    const longHits = result.diagnostics.filter((d) => d.file === "evals/too-long.eval.ts");
    expect(longHits.map((d) => d.line)).toEqual([5, 7, 9, 11, 13]);
    expect(longHits[0]?.message).toContain("16 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
    expect(longHits[1]?.message).toContain("16 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
    expect(longHits[2]?.message).toContain("25 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
    expect(longHits[3]?.message).toContain("21 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
    expect(longHits[4]?.message).toContain("16 word-equivalent units (limit 15: ~15 words / ~30 CJK chars)");
    for (const hit of longHits) {
      expect(hit.ruleId).toBe("taste/long-send-prompt");
      expect(hit.severity).toBe("warning");
      expect(hit.suggestion).toContain("~15 words / ~30 CJK chars");
      expect(hit.suggestion).toContain("niceeval-lint-disable-next-line taste/long-send-prompt -- <reason>");
    }
  });

  test("non-inline-prompt stays aligned with updated CJK word-density unit count", async () => {
    const cwd = await createTempProject({
      "package.json": JSON.stringify({ name: "non-inline-cjk-unit", private: true, type: "module" }),
      "evals/cjk-consts.eval.ts": `import { defineEval } from "niceeval";

const SHORT_ZH = "帮我建下周周报，目标写休假放松和远程跟进 Atlas 首周数据。";
const LONG_ZH = "查询台北当前天气，顺便确认明天早晚温差和降雨概率，温度请使用摄氏度。";

export default defineEval({
  async test(t) {
    await t.send(SHORT_ZH);
    await t.send(LONG_ZH);
    t.succeeded();
  },
});
`,
    });

    const result = await lintProject({
      cwd,
      rules: ["taste/long-send-prompt", "taste/non-inline-prompt"],
    });
    expect(result.diagnostics.map((d) => `${d.line}:${d.ruleId}`)).toEqual([
      "9:taste/long-send-prompt",
      "9:taste/non-inline-prompt",
    ]);
  });
});
