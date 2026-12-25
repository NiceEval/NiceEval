import { defineScoreEval } from "niceeval";
import { equals, eventMatch, toolMatch } from "niceeval/expect";

function authoringRejected(run: () => unknown): boolean {
  try {
    run();
    return false;
  } catch (error) {
    if (error instanceof TypeError) return true;
    throw error;
  }
}

export default defineScoreEval({
  description: "Agent QA captures complete scoped history once and preserves public model audit",
  judge: "judge-eval-override",
  async test(t) {
    // No send has occurred: the complete empty history measures zero locally.
    t.judge("ACCEPT: empty attempt history", { evidence: "history" }).recordOnly().label("Agent QA empty");
    const main = t.newSession();
    const firstTurn = await main.send("context/main-first");
    firstTurn.judge("ACCEPT: first turn history", { evidence: "history" }).gate(1).score(1).label("Agent QA turn");
    main
      .judge("ACCEPT: main session before second send", { evidence: "history" })
      .gate(1)
      .score(1)
      .label("Agent QA session snapshot");

    await main.send("context/main-second");
    const branch = t.newSession();
    await branch.send("context/branch");
    await branch.send("context/branch");

    // Extracting the method must retain the original turn receiver after later sends.
    const { judge } = firstTurn;
    judge("ACCEPT: detached first turn history", { evidence: "history" })
      .gate(1)
      .score(1)
      .label("Agent QA detached turn");
    main.judge("ACCEPT: both main session turns", { evidence: "history" }).gate(1).score(1).label("Agent QA session");
    t.judge("ACCEPT: all main and branch history", { evidence: "history" }).gate(1).score(1).label("Agent QA attempt");
    t.judge("ACCEPT: all assistant messages", { evidence: eventMatch("message", { role: "assistant" }) })
      .gate(1)
      .score(1)
      .label("Agent QA assistant events");
    t.judge("ACCEPT: all branch tool calls", { evidence: toolMatch("context_branch") })
      .gate(1)
      .score(1)
      .label("Agent QA branch tools");

    // Later material must not drift into any already registered QA capture.
    const valuesTurn = await main.send("assertion/values");
    valuesTurn.usedNoTools().gate().label("Agent QA no tools");
    t.check(
      authoringRejected(() => Reflect.apply(t.usedNoTools, t, [toolMatch("context_main")])),
      equals(true),
    )
      .gate()
      .label("Agent QA attempt rejects usedNoTools Match");
    main
      .check(
        authoringRejected(() => Reflect.apply(main.usedNoTools, main, [toolMatch("context_main")])),
        equals(true),
      )
      .gate()
      .label("Agent QA session rejects usedNoTools Match");
    valuesTurn
      .check(
        authoringRejected(() => Reflect.apply(valuesTurn.usedNoTools, valuesTurn, [toolMatch("context_main")])),
        equals(true),
      )
      .gate()
      .label("Agent QA turn rejects usedNoTools Match");
  },
});
