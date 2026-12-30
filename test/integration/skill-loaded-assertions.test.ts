import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { shared } from "niceeval/adapter";
import { lintProject } from "../../packages/niceeval/src/lint/public.ts";
import {
  createJudgeProject,
  narrowInspectionSuccess,
  planAndRunExperiment,
  readAssertionsList,
  readFullAssertionEntry,
  showJsonDocuments,
} from "./fixtures/judge-harness/harness.ts";

describe("skill.loaded eventMatch, loadedSkill/notLoadedSkill wrappers, and Codex commandActions", () => {
  let projectDir = "";
  const locators = new Map<string, string>();

  beforeAll(async () => {
    projectDir = await createJudgeProject("niceeval-skill-loaded-", {
      agent: `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export default defineAgent({
          name: "skill-test-agent",
          evidenceCoverage: completeEvidenceCoverage,
          async send(input) {
            if (input.text === "load-two") {
              return {
                status: "completed",
                events: [
                  { type: "skill.loaded", skill: "logseq-cli", operationId: "s1" },
                  { type: "skill.loaded", skill: "superpowers:brainstorming", operationId: "s2" },
                  {
                    type: "operation.started",
                    operationId: "op1",
                    operation: { kind: "tool", name: "shell", input: { command: "logseq list page" } },
                  },
                  {
                    type: "operation.finished",
                    operationId: "op1",
                    kind: "tool",
                    output: { exit_code: 0 },
                    status: "completed",
                  },
                  { type: "message", role: "assistant", text: "done" },
                ],
              };
            }
            if (input.text === "partial-no-skill") {
              return {
                status: "completed",
                evidenceCoverage: { events: { status: "partial", reason: "truncated-stream" } },
                events: [{ type: "message", role: "assistant", text: "done" }],
              };
            }
            if (input.text === "partial-with-skill") {
              return {
                status: "completed",
                evidenceCoverage: { events: { status: "partial", reason: "truncated-stream" } },
                events: [
                  { type: "skill.loaded", skill: "logseq-cli", operationId: "s3" },
                  { type: "message", role: "assistant", text: "done" },
                ],
              };
            }
            return {
              status: "completed",
              events: [{ type: "message", role: "assistant", text: "no skill" }],
            };
          },
        });
      `,
      evals: {
        "complete-pass.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { equals, eventMatch, pattern, toolMatch } from "niceeval/expect";
          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("load-two");
              turn.loadedSkill("logseq-cli").score(2).label("turn exact skill");
              turn.loadedSkill("superpowers:brainstorming").score(2).label("turn colon skill");
              turn.loadedSkill(pattern(/^logseq-/)).score(1).label("turn pattern skill");
              turn.loadedSkill().score(1).label("turn any skill");
              turn.notLoadedSkill("unused-skill").gate().score(1).label("turn unused absent");
              t.loadedSkill("logseq-cli").score(1).label("root exact skill");
              t.notLoadedSkill("unused-skill").score(1).label("root unused absent");
              t.check(turn.eventOccurrences, eventMatch("skill.loaded", { skill: "logseq-cli" }).exactly(1))
                .score(1)
                .label("explicit check eventMatch");
              turn.event(eventMatch("skill.loaded").exactly(2)).score(1).label("two skills loaded");
              turn.eventOrder([
                eventMatch("skill.loaded", { skill: "logseq-cli" }),
                eventMatch("operation.started", { tool: toolMatch("shell") }),
              ]).score(1).label("skill before shell");

              const session2 = t.newSession();
              await session2.send("none");
              session2.notLoadedSkill().score(1).label("session2 no skills");
              t.check(
                turn.eventOccurrences.filter((event) => event.type === "skill.loaded").map((event) => event.skill),
                equals(["logseq-cli", "superpowers:brainstorming"]),
              ).score(1).label("public event view exposes skill");
            },
          });
        `,
        "complete-fail.eval.ts": `
          import { defineScoreEval } from "niceeval";
          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("none");
              turn.loadedSkill("logseq-cli").score(2).label("missing skill fails");
              turn.notLoadedSkill("logseq-cli").score(1).label("absent skill passes");
            },
          });
        `,
        "partial-coverage.eval.ts": `
          import { defineScoreEval } from "niceeval";
          export default defineScoreEval({
            async test(t) {
              const t1 = await t.send("partial-with-skill");
              t1.loadedSkill("logseq-cli").score(1).label("partial positive hit passes");
              t1.notLoadedSkill("logseq-cli").recordOnly().label("partial negative definite fail");
              const t2 = await t.send("partial-no-skill");
              t2.loadedSkill("logseq-cli").recordOnly().label("partial missing stays unavailable");
              t2.notLoadedSkill("logseq-cli").recordOnly().label("partial absence stays unavailable");
            },
          });
        `,
        "lint-dangling-skill.eval.ts": `
          import { defineScoreEval } from "niceeval";
          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("load-two");
              turn.loadedSkill("logseq-cli").label("dangling");
              t.score(1);
            },
          });
        `,
      },
      experiments: {
        "skills.ts": `
          import { defineExperiment } from "niceeval";
          import adapter from "../agent.ts";
          export default defineExperiment({
            adapter,
            evals: ({ id }) => id !== "lint-dangling-skill",
          });
        `,
      },
    });

    const { status, run } = await planAndRunExperiment(projectDir, "skills");
    if (status !== "ready" || !run) throw new Error(`Expected ready run, got ${status}`);
    for (const slot of run.slots) {
      if (slot.publication.state === "published") {
        locators.set(String(slot.evalId), slot.publication.attemptLocator);
      }
    }
  }, 50_000);

  afterAll(async () => {
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  });

  test("evaluates loadedSkill, notLoadedSkill, eventMatch('skill.loaded'), and inspection detail cleanly", async () => {
    const passLocator = locators.get("complete-pass")!;
    const [passDoc] = await showJsonDocuments(projectDir, [passLocator]);
    const passAttempt = narrowInspectionSuccess(passDoc!, "attempt.get");
    expect(passAttempt.success).toBe(true);
    if (!passAttempt.success) return;
    expect(passAttempt.value.attempt.score?.state).toBe("complete");
    if (passAttempt.value.attempt.score?.state === "complete") {
      expect(passAttempt.value.attempt.score.earned).toBe(14);
    }

    const assertions = await readAssertionsList(projectDir, passLocator);
    const exactSkillEntry = assertions.find((item) => item.display.label === "turn exact skill");
    expect(exactSkillEntry?.check.state).toBe("matched");
    expect(exactSkillEntry).toBeDefined();
    const { entry: fullEntry } = await readFullAssertionEntry(projectDir, passLocator, exactSkillEntry!.entryId);
    expect(fullEntry.criterion.state).toBe("available");
    if (
      fullEntry.criterion.state === "available" &&
      "kind" in fullEntry.criterion.value &&
      fullEntry.criterion.value.kind === "builtin"
    ) {
      expect(fullEntry.criterion.value.id).toBe("occurrence");
      expect(fullEntry.criterion.value.data).toMatchObject({
        occurrence: "skill",
        assertion: "present",
        matcher: 'eventMatch(skill.loaded, "logseq-cli")',
      });
    }

    const failLocator = locators.get("complete-fail")!;
    const failAssertions = await readAssertionsList(projectDir, failLocator);
    expect(failAssertions.find((item) => item.display.label === "missing skill fails")?.check.state).toBe("mismatched");
    expect(failAssertions.find((item) => item.display.label === "absent skill passes")?.check.state).toBe("matched");
  });

  test("preserves three-valued coverage semantics for skill.loaded on partial event streams", async () => {
    const partialLocator = locators.get("partial-coverage")!;
    const assertions = await readAssertionsList(projectDir, partialLocator);
    expect(assertions.find((item) => item.display.label === "partial positive hit passes")?.check.state).toBe("matched");
    expect(assertions.find((item) => item.display.label === "partial negative definite fail")?.check.state).toBe(
      "mismatched",
    );
    expect(assertions.find((item) => item.display.label === "partial missing stays unavailable")?.check.state).toBe(
      "unavailable",
    );
    expect(assertions.find((item) => item.display.label === "partial absence stays unavailable")?.check.state).toBe(
      "unavailable",
    );
  });

  test("lint treats loadedSkill and notLoadedSkill as first-class assertion roots", async () => {
    const report = await lintProject({ cwd: projectDir });
    const passDiags = report.diagnostics.filter((d) => d.file.endsWith("complete-pass.eval.ts"));
    expect(passDiags).toEqual([]);
    const danglingDiags = report.diagnostics.filter((d) => d.file.endsWith("lint-dangling-skill.eval.ts"));
    expect(danglingDiags.some((d) => d.ruleId === "assertion/score-eval-dangling-check")).toBe(true);
  });

  test("parseCodex emits skill.loaded from structured commandActions reads without suppressing shell execution", () => {
    const jsonl = [
      {
        type: "item.started",
        item: {
          id: "cmd-1",
          type: "command_execution",
          command: "/bin/bash -lc 'cat .agents/skills/logseq-cli/SKILL.md'",
          commandActions: [
            {
              type: "read",
              command: "cat .agents/skills/logseq-cli/SKILL.md",
              name: "SKILL.md",
              path: ".agents/skills/logseq-cli/SKILL.md",
            },
          ],
          status: "inProgress",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "cmd-1",
          type: "command_execution",
          command: "/bin/bash -lc 'cat .agents/skills/logseq-cli/SKILL.md'",
          commandActions: [
            {
              type: "read",
              command: "cat .agents/skills/logseq-cli/SKILL.md",
              name: "SKILL.md",
              path: ".agents/skills/logseq-cli/SKILL.md",
            },
          ],
          exitCode: 0,
          aggregatedOutput: "# Logseq CLI",
          status: "completed",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "cmd-failed",
          type: "command_execution",
          command: "cat .agents/skills/missing/SKILL.md",
          commandActions: [
            {
              type: "read",
              command: "cat .agents/skills/missing/SKILL.md",
              name: "SKILL.md",
              path: ".agents/skills/missing/SKILL.md",
            },
          ],
          exitCode: 1,
          status: "failed",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "cmd-list",
          type: "command_execution",
          command: "ls .agents/skills/logseq-cli",
          commandActions: [{ type: "listFiles", command: "ls .agents/skills/logseq-cli", path: ".agents/skills/logseq-cli" }],
          exitCode: 0,
          status: "completed",
        },
      },
      {
        type: "item.completed",
        item: {
          id: "cmd-multi",
          type: "command_execution",
          command: "cat /workspace/.codex/skills/review/SKILL.md .agents/skills/logseq-cli/SKILL.md",
          commandActions: [
            { type: "read", command: "cat", name: "SKILL.md", path: "/workspace/.codex/skills/review/SKILL.md" },
            { type: "read", command: "cat", name: "SKILL.md", path: ".agents/skills/logseq-cli/SKILL.md" },
            { type: "read", command: "cat", name: "README.md", path: ".agents/skills/logseq-cli/README.md" },
          ],
          exitCode: 0,
          status: "completed",
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const parsed = shared.parseCodex(jsonl);
    const skillEvents = parsed.events.filter((e) => e.type === "skill.loaded");
    expect(skillEvents).toEqual([
      { type: "skill.loaded", skill: "logseq-cli", operationId: "cmd-1" },
      { type: "skill.loaded", skill: "review", operationId: "cmd-multi" },
      { type: "skill.loaded", skill: "logseq-cli", operationId: "cmd-multi" },
    ]);
    // Shell execution events remain faithfully recorded.
    expect(
      parsed.events.filter((e) => e.type === "operation.started" && e.operationId === "cmd-1"),
    ).toHaveLength(1);
    expect(
      parsed.events.filter((e) => e.type === "operation.finished" && e.operationId === "cmd-1"),
    ).toHaveLength(1);
  });
});
