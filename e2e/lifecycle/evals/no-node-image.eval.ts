import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineEval({
  description: "an Attempt starts from the prepared state",
  async test(t) {
    const turn = await t.send("report the prepared state");
    await turn.succeeded().require();
    t.check(turn.reply, includes("prepared"));
  },
});
