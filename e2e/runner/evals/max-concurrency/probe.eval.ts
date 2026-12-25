import { defineEval } from "niceeval";
import { includes } from "niceeval/expect";

export default defineEval({
  description: "runner max concurrency independent probe",
  async test(t) {
    const turn = await t.send("probe");
    await turn.succeeded().require();
    t.check(turn.reply, includes("max-concurrency-fixture-ok"));
  },
});
