import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineEval({
  description: "runner carry alpha",
  async test(t) {
    const turn = await t.send("alpha");
    await turn.succeeded().require();
    t.check(turn.reply, includes("runner-fixture-ok"));
  },
});
