import { defineScoreEval, type StreamEvent } from "niceeval";
import { completeEvidenceCoverage, defineAgent, makeSendFailure, type SendFailure } from "niceeval/adapter";
import { equals } from "niceeval/expect";

// Only the external Agent protocol is simulated. Coverage, joining, cuts,
// source retention, QA evaluation and provider requests belong to the candidate.
export const boundaryAgent = defineAgent({
  name: "eval-agent-qa-boundaries",
  evidenceCoverage: completeEvidenceCoverage,
  async send(input) {
    const events: StreamEvent[] = [];
    switch (input.text) {
      case "boundary/cross-a":
        events.push(
          {
            type: "operation.started",
            operationId: "cross-operation",
            operation: { kind: "tool", name: "boundary_cross", input: { marker: "CROSS_A_INPUT" } },
          },
          { type: "context.injected", text: "CROSS_A_INJECTED", source: "fixture-hook" },
          { type: "thinking", text: "CROSS_A_THINKING" },
          { type: "skill.loaded", skill: "cross-a-skill" },
          { type: "compaction", reason: "CROSS_A_SUMMARY_REASON" },
          { type: "message", role: "assistant", text: "CROSS_A_ASSISTANT" },
        );
        break;
      case "boundary/cross-b":
        events.push(
          {
            type: "operation.finished",
            operationId: "cross-operation",
            kind: "tool",
            status: "completed",
            output: { marker: "CROSS_B_OUTPUT" },
          },
          { type: "message", role: "assistant", text: "CROSS_B_ASSISTANT" },
        );
        break;
      case "boundary/failure":
        throw makeSendFailure({
          acceptance: "started",
          message: "BOUNDARY_SEND_FAILURE",
          events: [
            {
              type: "operation.started",
              operationId: "failure-operation",
              operation: { kind: "tool", name: "boundary_failure", input: { marker: "FAILURE_INPUT" } },
            },
            {
              type: "operation.finished",
              operationId: "failure-operation",
              kind: "tool",
              status: "failed",
              output: { marker: "FAILURE_OUTPUT" },
            },
            { type: "error", message: "FAILURE_ERROR_EVENT" },
            { type: "message", role: "assistant", text: "FAILURE_ASSISTANT" },
          ],
        });
      case "boundary/orphan":
        events.push(
          {
            type: "operation.finished",
            operationId: "orphan-operation",
            kind: "tool",
            status: "completed",
            output: { summary: "ORPHAN_OUTPUT_SUMMARY" },
          },
          { type: "message", role: "assistant", text: "ORPHAN_ASSISTANT" },
        );
        break;
      case "boundary/ambiguous":
        events.push(
          {
            type: "operation.started",
            operationId: "ambiguous-operation",
            operation: { kind: "tool", name: "boundary_ambiguous", input: { marker: "AMBIGUOUS_FIRST_INPUT" } },
          },
          {
            type: "operation.started",
            operationId: "ambiguous-operation",
            operation: { kind: "tool", name: "boundary_ambiguous", input: { marker: "AMBIGUOUS_SECOND_INPUT" } },
          },
          {
            type: "operation.finished",
            operationId: "ambiguous-operation",
            kind: "tool",
            status: "completed",
            output: { summary: "AMBIGUOUS_OUTPUT_SUMMARY" },
          },
          { type: "message", role: "assistant", text: "AMBIGUOUS_ASSISTANT" },
        );
        break;
      case "boundary/truncated":
        // The returned observation supplies a summary and a formal truncation
        // receipt, with no full output for the candidate to reconstruct.
        events.push(
          {
            type: "operation.started",
            operationId: "truncated-operation",
            operation: { kind: "tool", name: "boundary_truncated", input: { marker: "TRUNCATED_INPUT" } },
          },
          {
            type: "operation.finished",
            operationId: "truncated-operation",
            kind: "tool",
            status: "completed",
            output: { summary: "TRUNCATED_OUTPUT_SUMMARY" },
            truncated: [{ path: "output", originalBytes: 10000 }],
          },
          { type: "message", role: "assistant", text: "TRUNCATED_ASSISTANT" },
        );
        break;
      case "boundary/events":
      case "boundary/messages":
      case "boundary/actions":
      case "boundary/metrics":
      case "boundary/baseline":
        events.push({ type: "message", role: "assistant", text: `COVERAGE_ASSISTANT:${input.text}` });
        break;
      default:
        throw new Error(`Unknown Agent QA boundary input: ${input.text}`);
    }
    return {
      status: "completed" as const,
      events,
      ...(input.text === "boundary/events"
        ? { evidenceCoverage: { events: { status: "partial" as const, reason: "BOUNDARY_EVENTS_PARTIAL" } } }
        : input.text === "boundary/messages"
          ? { evidenceCoverage: { messages: { status: "partial" as const, reason: "BOUNDARY_MESSAGES_PARTIAL" } } }
          : input.text === "boundary/actions"
            ? { evidenceCoverage: { actions: { status: "partial" as const, reason: "BOUNDARY_ACTIONS_PARTIAL" } } }
            : input.text === "boundary/metrics"
              ? {
                  evidenceCoverage: {
                    usage: { status: "partial" as const, reason: "BOUNDARY_USAGE_PARTIAL" },
                    data: { status: "partial" as const, reason: "BOUNDARY_DATA_PARTIAL" },
                  },
                }
              : {}),
    };
  },
});

const events = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const turn = await session.send("boundary/events");
    turn.judge("ACCEPT: partial events turn", { evidence: "history" }).recordOnly().label("Boundary events turn");
    session
      .judge("ACCEPT: partial events session", { evidence: "history" })
      .recordOnly()
      .label("Boundary events session");
    t.judge("ACCEPT: partial events root", { evidence: "history" }).recordOnly().label("Boundary events root");
  },
});
const messages = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const turn = await session.send("boundary/messages");
    turn.judge("ACCEPT: partial messages turn", { evidence: "history" }).recordOnly().label("Boundary messages turn");
    session
      .judge("ACCEPT: partial messages session", { evidence: "history" })
      .recordOnly()
      .label("Boundary messages session");
    t.judge("ACCEPT: partial messages root", { evidence: "history" }).recordOnly().label("Boundary messages root");
  },
});
const actions = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const turn = await session.send("boundary/actions");
    turn.judge("ACCEPT: partial actions turn", { evidence: "history" }).recordOnly().label("Boundary actions turn");
    session
      .judge("ACCEPT: partial actions session", { evidence: "history" })
      .recordOnly()
      .label("Boundary actions session");
    t.judge("ACCEPT: partial actions root", { evidence: "history" }).recordOnly().label("Boundary actions root");
  },
});
const metrics = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const turn = await session.send("boundary/metrics");
    turn
      .judge("ACCEPT: partial metrics turn history", { evidence: "history" })
      .gate(1)
      .score(1)
      .label("Boundary metrics turn");
    session
      .judge("ACCEPT: partial metrics session history", { evidence: "history" })
      .gate(1)
      .score(1)
      .label("Boundary metrics session");
    t.judge("ACCEPT: partial metrics root history", { evidence: "history" })
      .gate(1)
      .score(1)
      .label("Boundary metrics root");
  },
});
const crossTurn = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const a = await session.send("boundary/cross-a");
    const b = await session.send("boundary/cross-b");
    const { judge } = a;
    judge("ACCEPT: cross A cut after B", { evidence: "history" }).gate(1).score(1).label("Boundary cross A");
    b.judge("ACCEPT: cross B joined input and output", { evidence: "history" })
      .gate(1)
      .score(1)
      .label("Boundary cross B");
    session
      .judge("ACCEPT: cross whole session history", { evidence: "history" })
      .gate(1)
      .score(1)
      .label("Boundary cross session");
  },
});
const failure = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    await session.send("boundary/baseline");
    let rejected: SendFailure | undefined;
    try {
      await session.send("boundary/failure");
    } catch (error) {
      if (typeof error !== "object" || error === null || !("type" in error) || error.type !== "agent-send-failed")
        throw error;
      rejected = error as SendFailure;
    }
    t.check(rejected?.message, equals("BOUNDARY_SEND_FAILURE")).gate().label("Boundary SendFailure caught");
    session
      .judge("ACCEPT: failed session observed history", { evidence: "history" })
      .recordOnly()
      .label("Boundary failure session");
    t.judge("ACCEPT: failed root observed history", { evidence: "history" })
      .recordOnly()
      .label("Boundary failure root");
  },
});
const orphan = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const turn = await session.send("boundary/orphan");
    turn.judge("ACCEPT: orphan turn history", { evidence: "history" }).recordOnly().label("Boundary orphan turn");
    session
      .judge("ACCEPT: orphan session history", { evidence: "history" })
      .recordOnly()
      .label("Boundary orphan session");
    t.judge("ACCEPT: orphan root history", { evidence: "history" }).recordOnly().label("Boundary orphan root");
  },
});
const ambiguous = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const turn = await session.send("boundary/ambiguous");
    turn.judge("ACCEPT: ambiguous turn history", { evidence: "history" }).recordOnly().label("Boundary ambiguous turn");
    session
      .judge("ACCEPT: ambiguous session history", { evidence: "history" })
      .recordOnly()
      .label("Boundary ambiguous session");
    t.judge("ACCEPT: ambiguous root history", { evidence: "history" }).recordOnly().label("Boundary ambiguous root");
  },
});
const truncated = defineScoreEval({
  judge: "judge-eval-override",
  async test(t) {
    const session = t.newSession();
    const turn = await session.send("boundary/truncated");
    turn.judge("ACCEPT: truncated turn history", { evidence: "history" }).recordOnly().label("Boundary truncated turn");
    session
      .judge("ACCEPT: truncated session history", { evidence: "history" })
      .recordOnly()
      .label("Boundary truncated session");
    t.judge("ACCEPT: truncated root history", { evidence: "history" }).recordOnly().label("Boundary truncated root");
  },
});

export default { actions, ambiguous, crossTurn, events, failure, messages, metrics, orphan, truncated };
