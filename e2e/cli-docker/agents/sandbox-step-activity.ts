import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";

export const sandboxStepActivityAgent = defineSandboxAgent({
  name: "cli-sandbox-step-activity",
  evidenceCoverage: {
    ...completeEvidenceCoverage,
    usage: { status: "unavailable", reason: "deterministic fixture does not report token usage" },
  },
  install: {
    identity: { agent: "cli-sandbox-step-activity", version: "1", revision: "1" },
    probe: shell("true"),
  },
  send: async () => {
    return {
      status: "completed",
      events: [{ type: "message", role: "assistant", text: "sandbox steps completed" }],
    };
  },
});
