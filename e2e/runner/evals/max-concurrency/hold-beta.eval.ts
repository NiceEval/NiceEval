import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineEval({
  description: "runner max concurrency holding beta",
  async test(t) {
    const turn = await t.send("hold beta");
    await turn.succeeded().require();
    t.check(turn.reply, includes("max-concurrency-fixture-ok"));
  },
});
