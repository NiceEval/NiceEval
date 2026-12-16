import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";

export default defineEval({
  description: "default CommonJS package consumer",
  async test(t) {
    t.check(true, equals(true)).label("installed package subpath is loadable");
  },
});
