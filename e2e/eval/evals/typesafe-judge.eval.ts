import { defineAdapter } from "niceeval";
import { defineJudge, factuality, faithfulness, instructionFollowing } from "niceeval/expect";
import { TypesafeProvider } from "niceeval/judge";

export const typesafeApplication = defineAdapter({
  name: "typesafe-judge",
  create: () => ({ answer: () => "Paris" }),
});
const quality = defineJudge({
  rubric: "Rate the answer.",
  anchors: [
    { measurement: 0, description: "Incorrect" },
    { measurement: 0.2, description: "Partial" },
    { measurement: 1, description: "Complete" },
  ],
});
const wideScale = defineJudge({
  rubric: "Rate the answer.",
  anchors: Array.from({ length: 11 }, (_, index) => ({ measurement: index / 10, description: `Level ${index}` })),
});

export default typesafeApplication.defineScoreEval({
  judge: TypesafeProvider({ model: "jev-fixture", baseUrl: process.env.NICEEVAL_E2E_TYPESAFE_URL }),
  test(t) {
    const output = t.answer();
    t.check(output, quality).score(10).label("Nonuniform score");
    t.check({ input: "Capital?", output, expected: "Paris" }, factuality()).score(10).label("Classification");
    t.check({ instructions: ["Name the capital", "Explain why"], output }, instructionFollowing())
      .score(10)
      .label("Batch");
    t.check({ input: "Capital?", output, context: "Paris is the capital." }, faithfulness())
      .score(10)
      .label("Unsupported extraction");
    t.check(output, wideScale).score(10).label("Unsupported anchors");
  },
});
