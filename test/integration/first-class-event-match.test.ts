import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { eventMatch, includes, not, pattern, toolMatch } from "niceeval/expect";
import {
  createJudgeProject,
  narrowInspectionSuccess,
  planAndRunExperiment,
  readAssertionsList,
  readFullAssertionEntry,
  showJsonDocuments,
} from "./fixtures/judge-harness/harness.ts";

describe("first-class eventMatch for context.injected, compaction, subagent, input.requested, and error", () => {
  let projectDir = "";
  const locators = new Map<string, string>();

  beforeAll(async () => {
    projectDir = await createJudgeProject("niceeval-first-class-events-", {
      agent: `
        import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
        export default defineAgent({
          name: "first-class-events-agent",
          evidenceCoverage: completeEvidenceCoverage,
          async send(input) {
            if (input.text === "rich-turn") {
              return {
                status: "completed",
                events: [
                  {
                    type: "context.injected",
                    source: "SessionStart",
                    text: "Follow workspace security policy v2.",
                  },
                  {
                    type: "context.injected",
                    text: "Anonymous hook reminder without source.",
                  },
                  {
                    type: "operation.started",
                    operationId: "sub-1",
                    operation: { kind: "subagent", name: "Code Reviewer" },
                  },
                  {
                    type: "operation.started",
                    operationId: "tool-1",
                    operation: { kind: "tool", name: "shell", input: { command: "pnpm test" } },
                  },
                  {
                    type: "operation.finished",
                    operationId: "tool-1",
                    kind: "tool",
                    output: { exit_code: 0 },
                    status: "completed",
                  },
                  {
                    type: "operation.finished",
                    operationId: "sub-1",
                    kind: "subagent",
                    output: { summary: "looks good" },
                    status: "completed",
                  },
                  {
                    type: "operation.started",
                    operationId: "sub-2",
                    operation: { kind: "subagent", name: "planner:v1" },
                  },
                  {
                    type: "operation.finished",
                    operationId: "sub-2",
                    kind: "subagent",
                    output: { error: "timeout" },
                    status: "failed",
                  },
                  {
                    type: "compaction",
                    reason: "token-limit",
                  },
                  {
                    type: "compaction",
                  },
                  {
                    type: "error",
                    message: "Transient rate limit 429; retried",
                  },
                  { type: "message", role: "assistant", text: "all done" },
                ],
              };
            }
            if (input.text === "hitl-wait") {
              return {
                status: "waiting",
                events: [
                  {
                    type: "input.requested",
                    request: {
                      id: "req-1",
                      prompt: "Approve destructive cleanup?",
                      action: "shell",
                    },
                  },
                  {
                    type: "input.requested",
                    request: {
                      id: "req-2",
                      display: "Confirm deployment target",
                    },
                  },
                  {
                    type: "input.requested",
                    request: {
                      id: "req-3",
                      action: "file_write",
                    },
                  },
                ],
              };
            }
            if (input.text === "cross-turn-start") {
              return {
                status: "completed",
                events: [
                  {
                    type: "operation.started",
                    operationId: "sub-cross",
                    operation: { kind: "subagent", name: "Deep Researcher" },
                  },
                  { type: "message", role: "assistant", text: "started background research" },
                ],
              };
            }
            if (input.text === "cross-turn-finish") {
              return {
                status: "completed",
                events: [
                  {
                    type: "operation.finished",
                    operationId: "sub-cross",
                    kind: "subagent",
                    status: "completed",
                    output: { ok: true },
                  },
                  { type: "message", role: "assistant", text: "finished research" },
                ],
              };
            }
            if (input.text === "failed-turn") {
              return {
                status: "failed",
                events: [
                  { type: "error", message: "Fatal sandbox crash ECONNRESET" },
                ],
              };
            }
            if (input.text === "partial-present") {
              return {
                status: "completed",
                evidenceCoverage: { events: { status: "partial", reason: "truncated-stream" } },
                events: [
                  { type: "context.injected", source: "UserPromptSubmit", text: "Injected hint" },
                  { type: "compaction", reason: "window-cap" },
                  {
                    type: "operation.started",
                    operationId: "psub-1",
                    operation: { kind: "subagent", name: "Audit Bot" },
                  },
                  {
                    type: "operation.finished",
                    operationId: "psub-1",
                    kind: "subagent",
                    status: "completed",
                  },
                  { type: "input.requested", request: { prompt: "Continue?", action: "confirm" } },
                  { type: "error", message: "Partial stream error" },
                  { type: "message", role: "assistant", text: "done" },
                ],
              };
            }
            if (input.text === "partial-empty") {
              return {
                status: "completed",
                evidenceCoverage: { events: { status: "partial", reason: "truncated-stream" } },
                events: [{ type: "message", role: "assistant", text: "nothing else" }],
              };
            }
            return {
              status: "completed",
              events: [{ type: "message", role: "assistant", text: "plain reply" }],
            };
          },
          async respond() {
            return {
              status: "completed",
              events: [{ type: "message", role: "assistant", text: "approved" }],
            };
          },
        });
      `,
      evals: {
        "all-five-pass.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { and, equals, eventMatch, includes, not, or, pattern, toolMatch } from "niceeval/expect";

          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("rich-turn");

              // 1. context.injected
              turn.event(eventMatch("context.injected").exactly(2)).score(1).label("context count");
              turn
                .event(eventMatch("context.injected", { source: "SessionStart", text: includes("security policy") }))
                .score(1)
                .label("context exact source and text");
              turn
                .event(eventMatch("context.injected", { source: pattern(/^Session/) }))
                .score(1)
                .label("context pattern source");
              turn
                .event(eventMatch("context.injected", { text: includes("Anonymous hook") }).exactly(1))
                .score(1)
                .label("context without source matches text");
              turn
                .notEvent(eventMatch("context.injected", { source: "MissingHook" }))
                .score(1)
                .label("context missing source absent");
              // Omitted source must be mismatched even for negated source matcher.
              turn
                .event(eventMatch("context.injected", { source: not(includes("SessionStart")) }))
                .recordOnly()
                .label("context omitted source does not match negated source");

              // 2. compaction
              turn.event(eventMatch("compaction").exactly(2)).score(1).label("compaction count");
              turn.event(eventMatch("compaction", { reason: "token-limit" }).exactly(1)).score(1).label("compaction exact reason");
              turn.event(eventMatch("compaction", { reason: includes("limit") }).exactly(1)).score(1).label("compaction match reason");
              turn.notEvent(eventMatch("compaction", { reason: "Context compacted." })).score(1).label("compaction omits synthetic placeholder");
              turn
                .event(eventMatch("compaction", { reason: not(includes("token")) }))
                .recordOnly()
                .label("compaction omitted reason does not match negated reason");

              // 3. subagent (lossless names on start & finish, strictly separated from tool operations)
              turn.event(eventMatch("subagent").exactly(4)).score(1).label("subagent total count");
              turn
                .event(eventMatch("subagent", { name: "Code Reviewer", state: "started" }).exactly(1))
                .score(1)
                .label("subagent lossless name started");
              turn
                .event(eventMatch("subagent", { name: "Code Reviewer", state: "completed" }).exactly(1))
                .score(1)
                .label("subagent lossless name completed");
              turn
                .event(eventMatch("subagent", { name: pattern(/^planner:/), state: "failed" }).exactly(1))
                .score(1)
                .label("subagent pattern name failed");
              turn
                .notEvent(eventMatch("subagent", { name: "Code Reviewer", state: "failed" }))
                .score(1)
                .label("subagent wrong state absent");
              // Tool operation events remain strictly tool-only (exclude subagents).
              turn.event(eventMatch("operation.started").exactly(1)).score(1).label("operation.started stays tool-only");
              turn.event(eventMatch("operation.finished").exactly(1)).score(1).label("operation.finished stays tool-only");

              // 4. error
              turn.event(eventMatch("error").exactly(1)).score(1).label("error any");
              turn.event(eventMatch("error", { message: includes("429") })).score(1).label("error includes");
              turn.notEvent(eventMatch("error", { message: includes("ECONNRESET") })).score(1).label("error unrelated absent");

              // Composition (and / or / eventOrder / quantifiers)
              turn
                .event(and(eventMatch("subagent", { name: "Code Reviewer" }), eventMatch("subagent", { state: "completed" })))
                .score(1)
                .label("event and composition");
              turn
                .event(or(eventMatch("compaction", { reason: "token-limit" }), eventMatch("error", { message: includes("429") })).exactly(2))
                .score(1)
                .label("event or composition count");
              turn
                .eventOrder([
                  eventMatch("context.injected", { source: "SessionStart" }),
                  eventMatch("subagent", { name: "Code Reviewer", state: "started" }),
                  eventMatch("operation.started", { tool: toolMatch("shell") }),
                  eventMatch("subagent", { name: "Code Reviewer", state: "completed" }),
                  eventMatch("compaction", { reason: "token-limit" }),
                  eventMatch("error", { message: includes("429") }),
                ])
                .score(1)
                .label("rich turn eventOrder");

              // Public EventOccurrenceView projection check (identity-free, omitted optional keys absent)
              const contextViews = turn.eventOccurrences.filter((e) => e.type === "context.injected");
              t.check(
                contextViews.map((e) => ({ keys: Object.keys(e).sort(), text: e.text, source: e.source })),
                equals([
                  { keys: ["source", "text", "type"], text: "Follow workspace security policy v2.", source: "SessionStart" },
                  { keys: ["text", "type"], text: "Anonymous hook reminder without source.", source: undefined },
                ]),
              )
                .score(1)
                .label("context public views");

              const compactionViews = turn.eventOccurrences.filter((e) => e.type === "compaction");
              t.check(
                compactionViews.map((e) => ({ keys: Object.keys(e).sort(), reason: e.reason })),
                equals([
                  { keys: ["reason", "type"], reason: "token-limit" },
                  { keys: ["type"], reason: undefined },
                ]),
              )
                .score(1)
                .label("compaction public views");

              const subagentViews = turn.eventOccurrences.filter((e) => e.type === "subagent");
              t.check(
                subagentViews,
                equals([
                  { type: "subagent", name: "Code Reviewer", state: "started" },
                  { type: "subagent", name: "Code Reviewer", state: "completed" },
                  { type: "subagent", name: "planner:v1", state: "started" },
                  { type: "subagent", name: "planner:v1", state: "failed" },
                ]),
              )
                .score(1)
                .label("subagent public views");

              // 5. input.requested on waiting turn + respond + failed turn
              const hitlSession = t.newSession();
              const waitTurn = await hitlSession.send("hitl-wait");
              waitTurn.event(eventMatch("input.requested").exactly(3)).score(1).label("input.requested count");
              waitTurn
                .event(eventMatch("input.requested", { prompt: includes("destructive"), action: "shell" }).exactly(1))
                .score(1)
                .label("input.requested prompt and action");
              waitTurn
                .event(eventMatch("input.requested", { prompt: includes("deployment target") }).exactly(1))
                .score(1)
                .label("input.requested display fallback prompt");
              waitTurn
                .event(eventMatch("input.requested", { action: pattern(/^file_/) }).exactly(1))
                .score(1)
                .label("input.requested pattern action");
              waitTurn
                .notEvent(eventMatch("input.requested", { prompt: includes("deployment"), action: "shell" }))
                .score(1)
                .label("input.requested omitted action mismatches");
              waitTurn
                .notEvent(eventMatch("input.requested", { prompt: includes("anything"), action: "file_write" }))
                .score(1)
                .label("input.requested omitted prompt mismatches");

              const inputViews = waitTurn.eventOccurrences.filter((e) => e.type === "input.requested");
              t.check(
                inputViews.map((e) => ({ keys: Object.keys(e).sort(), prompt: e.prompt, action: e.action })),
                equals([
                  { keys: ["action", "prompt", "type"], prompt: "Approve destructive cleanup?", action: "shell" },
                  { keys: ["prompt", "type"], prompt: "Confirm deployment target", action: undefined },
                  { keys: ["action", "type"], prompt: undefined, action: "file_write" },
                ]),
              )
                .score(1)
                .label("input.requested public views");

              await hitlSession.respond(waitTurn.inputRequests.map((request) => ({ request, text: "yes" })));
              hitlSession.event(eventMatch("input.requested", { action: "shell" })).score(1).label("session input.requested");

              // Cross-turn subagent lossless correlation in session & attempt scope
              const crossSession = t.newSession();
              await crossSession.send("cross-turn-start");
              await crossSession.send("cross-turn-finish");
              crossSession
                .eventOrder([
                  eventMatch("subagent", { name: "Deep Researcher", state: "started" }),
                  eventMatch("subagent", { name: "Deep Researcher", state: "completed" }),
                ])
                .score(1)
                .label("cross-turn subagent order");
              t.event(eventMatch("subagent", { name: "Deep Researcher", state: "completed" }))
                .score(1)
                .label("attempt cross-turn subagent");

              // Failed turn with error event
              const failSession = t.newSession();
              const failedTurn = await failSession.send("failed-turn", { allowFailed: true });
              failedTurn
                .event(eventMatch("error", { message: pattern(/ECONNRESET/) }))
                .score(1)
                .label("failed turn error event");
              t.check(failedTurn.eventOccurrences, eventMatch("error", { message: includes("Fatal") }).atMost(1))
                .score(1)
                .label("failed turn error atMost");
            },
          });
        `,
        "optional-omitted-mismatch.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { eventMatch, includes } from "niceeval/expect";

          export default defineScoreEval({
            async test(t) {
              const turn = await t.send("rich-turn");
              turn.event(eventMatch("context.injected", { source: "Other", text: includes("Anonymous") })).score(1).label("omitted source mismatch");
              turn.event(eventMatch("compaction", { reason: "unknown-reason" })).score(1).label("omitted reason mismatch");

              const waitTurn = await t.newSession().send("hitl-wait");
              waitTurn.event(eventMatch("input.requested", { prompt: includes("nope"), action: "file_write" })).score(1).label("omitted prompt mismatch");
              waitTurn.event(eventMatch("input.requested", { prompt: includes("deployment"), action: "deploy" })).score(1).label("omitted action mismatch");
            },
          });
        `,
        "partial-coverage.eval.ts": `
          import { defineScoreEval } from "niceeval";
          import { eventMatch, includes } from "niceeval/expect";

          export default defineScoreEval({
            async test(t) {
              const present = await t.send("partial-present");
              present.event(eventMatch("context.injected", { source: "UserPromptSubmit" })).score(1).label("partial context hit");
              present.event(eventMatch("compaction", { reason: "window-cap" })).score(1).label("partial compaction hit");
              present.event(eventMatch("subagent", { name: "Audit Bot", state: "completed" })).score(1).label("partial subagent hit");
              present.event(eventMatch("input.requested", { action: "confirm" })).score(1).label("partial input hit");
              present.event(eventMatch("error", { message: includes("Partial") })).score(1).label("partial error hit");
              present
                .eventOrder([
                  eventMatch("context.injected", { source: "UserPromptSubmit" }),
                  eventMatch("error", { message: includes("Partial") }),
                ])
                .score(1)
                .label("partial order hit");

              present.notEvent(eventMatch("compaction", { reason: "window-cap" })).recordOnly().label("partial compaction definite fail");
              present.notEvent(eventMatch("error")).recordOnly().label("partial error definite fail");

              const empty = await t.send("partial-empty");
              empty.event(eventMatch("context.injected")).recordOnly().label("partial missing context unavailable");
              empty.notEvent(eventMatch("context.injected")).recordOnly().label("partial absent context unavailable");
              empty.event(eventMatch("compaction")).recordOnly().label("partial missing compaction unavailable");
              empty.notEvent(eventMatch("compaction")).recordOnly().label("partial absent compaction unavailable");
              empty.event(eventMatch("subagent")).recordOnly().label("partial missing subagent unavailable");
              empty.notEvent(eventMatch("subagent")).recordOnly().label("partial absent subagent unavailable");
              empty.event(eventMatch("input.requested")).recordOnly().label("partial missing input unavailable");
              empty.notEvent(eventMatch("input.requested")).recordOnly().label("partial absent input unavailable");
              empty.event(eventMatch("error")).recordOnly().label("partial missing error unavailable");
              empty.notEvent(eventMatch("error")).recordOnly().label("partial absent error unavailable");
              empty
                .eventOrder([eventMatch("compaction"), eventMatch("error")])
                .recordOnly()
                .label("partial missing order unavailable");
            },
          });
        `,
      },
      experiments: {
        "events.ts": `
          import { defineExperiment } from "niceeval";
          import adapter from "../agent.ts";
          export default defineExperiment({
            adapter,
            evals: ["all-five-pass", "optional-omitted-mismatch", "partial-coverage"],
          });
        `,
      },
    });

    const { status, run } = await planAndRunExperiment(projectDir, "events");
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

  test("validates eventMatch options strictly at construction time", () => {
    expect(() => eventMatch("thinking" as never)).toThrow(TypeError);
    expect(() => eventMatch("context.injected", { unknown: "x" } as never)).toThrow(TypeError);
    expect(() => eventMatch("context.injected", { source: "" })).toThrow(TypeError);
    expect(() => eventMatch("context.injected", { source: 123 as never })).toThrow(TypeError);
    expect(() => eventMatch("context.injected", { source: toolMatch("shell") as never })).toThrow(TypeError);
    expect(() => eventMatch("context.injected", { text: "plain" as never })).toThrow(TypeError);

    expect(() => eventMatch("compaction", { unknown: "x" } as never)).toThrow(TypeError);
    expect(() => eventMatch("compaction", { reason: "" })).toThrow(TypeError);
    expect(() => eventMatch("compaction", { reason: toolMatch("shell") as never })).toThrow(TypeError);

    expect(() => eventMatch("subagent", { unknown: "x" } as never)).toThrow(TypeError);
    expect(() => eventMatch("subagent", { name: "" })).toThrow(TypeError);
    expect(() => eventMatch("subagent", { name: toolMatch("shell") as never })).toThrow(TypeError);
    expect(() => eventMatch("subagent", { state: "rejected" as never })).toThrow(TypeError);

    expect(() => eventMatch("input.requested", { unknown: "x" } as never)).toThrow(TypeError);
    expect(() => eventMatch("input.requested", { prompt: "plain" as never })).toThrow(TypeError);
    expect(() => eventMatch("input.requested", { action: "" })).toThrow(TypeError);
    expect(() => eventMatch("input.requested", { action: toolMatch("shell") as never })).toThrow(TypeError);

    expect(() => eventMatch("error", { unknown: "x" } as never)).toThrow(TypeError);
    expect(() => eventMatch("error", { message: "plain" as never })).toThrow(TypeError);
    expect(() => eventMatch("error", { message: toolMatch("shell") as never })).toThrow(TypeError);

    // Valid options construct cleanly with descriptive matcher names
    expect(eventMatch("context.injected").name).toBe("eventMatch(context.injected)");
    expect(eventMatch("context.injected", { source: "SessionStart", text: includes("ok") }).name).toBe(
      'eventMatch(context.injected, source="SessionStart", text=includes("ok"))',
    );
    expect(eventMatch("compaction", { reason: "token-limit" }).name).toBe('eventMatch(compaction, reason="token-limit")');
    expect(eventMatch("subagent", { name: "Code Reviewer", state: "completed" }).name).toBe(
      'eventMatch(subagent, name="Code Reviewer", state=completed)',
    );
    expect(eventMatch("input.requested", { prompt: pattern(/ok/), action: "shell" }).name).toBe(
      'eventMatch(input.requested, prompt=pattern(/ok/), action="shell")',
    );
    expect(eventMatch("error", { message: not(includes("ok")) }).name).toBe(
      'eventMatch(error, message=not(includes("ok")))',
    );
  });

  test("evaluates all 5 first-class event types, lossless fields, ordering, and public views", async () => {
    const passLocator = locators.get("all-five-pass")!;
    const assertions = await readAssertionsList(projectDir, passLocator);
    const byLabel = new Map(assertions.map((item) => [item.display.label, item]));

    const expectedMismatched = new Set([
      "context omitted source does not match negated source",
      "compaction omitted reason does not match negated reason",
    ]);
    const unexpectedStates = assertions
      .filter((item) => {
        const expected = expectedMismatched.has(item.display.label ?? "") ? "mismatched" : "matched";
        return item.check.state !== expected;
      })
      .map((item) => `${item.display.label}:${item.check.state}`);
    expect(unexpectedStates).toEqual([]);

    const [passDoc] = await showJsonDocuments(projectDir, [passLocator]);
    const passAttempt = narrowInspectionSuccess(passDoc!, "attempt.get");
    expect(passAttempt.success).toBe(true);
    if (!passAttempt.success) return;
    expect(passAttempt.value.attempt.verdict).toBe("scored");
    expect(passAttempt.value.attempt.score?.state).toBe("complete");
    if (passAttempt.value.attempt.score?.state === "complete") {
      expect(passAttempt.value.attempt.score.earned).toBe(passAttempt.value.attempt.score.possible);
      expect(passAttempt.value.attempt.score.possible).toBe(37);
    }

    // Omitted optional fields must mismatch even when constrained by not(...)
    expect(byLabel.get("context omitted source does not match negated source")?.check.state).toBe("mismatched");
    expect(byLabel.get("compaction omitted reason does not match negated reason")?.check.state).toBe("mismatched");

    // Verify criterion records occurrence: "event" for non-skill event matchers
    const subagentEntry = byLabel.get("subagent lossless name completed");
    expect(subagentEntry?.check.state).toBe("matched");
    const { entry: fullEntry } = await readFullAssertionEntry(projectDir, passLocator, subagentEntry!.entryId);
    expect(fullEntry.criterion.state).toBe("available");
    if (
      fullEntry.criterion.state === "available" &&
      "kind" in fullEntry.criterion.value &&
      fullEntry.criterion.value.kind === "builtin"
    ) {
      expect(fullEntry.criterion.value.id).toBe("occurrence");
      expect(fullEntry.criterion.value.data).toMatchObject({
        occurrence: "event",
        assertion: "count",
        matcher: 'eventMatch(subagent, name="Code Reviewer", state=completed)',
      });
    }
  });

  test("returns mismatched with clear diagnostics when constrained optional fields are omitted", async () => {
    const mismatchLocator = locators.get("optional-omitted-mismatch")!;
    const assertions = await readAssertionsList(projectDir, mismatchLocator);
    const byLabel = new Map(assertions.map((item) => [item.display.label, item]));

    for (const label of [
      "omitted source mismatch",
      "omitted reason mismatch",
      "omitted prompt mismatch",
      "omitted action mismatch",
    ]) {
      expect(byLabel.get(label)?.check.state, label).toBe("mismatched");
    }

    const sourceEntry = byLabel.get("omitted source mismatch")!;
    const { entry: fullSource } = await readFullAssertionEntry(projectDir, mismatchLocator, sourceEntry.entryId);
    expect(JSON.stringify(fullSource)).toContain("context-injected-source-missing");

    const promptEntry = byLabel.get("omitted prompt mismatch")!;
    const { entry: fullPrompt } = await readFullAssertionEntry(projectDir, mismatchLocator, promptEntry.entryId);
    expect(JSON.stringify(fullPrompt)).toContain("input-requested-prompt-missing");
  });

  test("preserves three-valued partial coverage semantics for all 5 first-class event types", async () => {
    const partialLocator = locators.get("partial-coverage")!;
    const assertions = await readAssertionsList(projectDir, partialLocator);
    const byLabel = new Map(assertions.map((item) => [item.display.label, item]));

    for (const label of [
      "partial context hit",
      "partial compaction hit",
      "partial subagent hit",
      "partial input hit",
      "partial error hit",
      "partial order hit",
    ]) {
      expect(byLabel.get(label)?.check.state, label).toBe("matched");
    }

    for (const label of ["partial compaction definite fail", "partial error definite fail"]) {
      expect(byLabel.get(label)?.check.state, label).toBe("mismatched");
    }

    for (const label of [
      "partial missing context unavailable",
      "partial absent context unavailable",
      "partial missing compaction unavailable",
      "partial absent compaction unavailable",
      "partial missing subagent unavailable",
      "partial absent subagent unavailable",
      "partial missing input unavailable",
      "partial absent input unavailable",
      "partial missing error unavailable",
      "partial absent error unavailable",
      "partial missing order unavailable",
    ]) {
      expect(byLabel.get(label)?.check.state, label).toBe("unavailable");
    }
  });
});
