import { defineExperiment } from "niceeval";
import { instaboxSandbox, shell } from "niceeval/sandbox";
import { preContextErrorAgent } from "../../agents/deterministic.ts";

export default defineExperiment({
  adapter: preContextErrorAgent,
  sandboxCache: { before: "use" },
  sandbox: instaboxSandbox({ template: "minimal", lifetimeMs: 600_000 }).before(
    shell({ id: "prepare-fixture", command: "true", changeFrequency: 10 }),
  ),
  evals: ["greet/hello"],
  attempts: 3,
});
