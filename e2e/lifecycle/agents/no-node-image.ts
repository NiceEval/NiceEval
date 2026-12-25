import { appendFile } from "node:fs/promises";
import { completeEvidenceCoverage, defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";

const journal = process.env.NICEEVAL_E2E_NO_NODE_JOURNAL;

/** Reports, on the host, which prepared state each Attempt started from. */
export const noNodeAgent = defineSandboxAgent({
  name: "lifecycle-no-node-image",
  evidenceCoverage: {
    ...completeEvidenceCoverage,
    usage: { status: "unavailable", reason: "deterministic fixture has no token usage" } as const,
  },
  install: {
    identity: { agent: "lifecycle-no-node-image", version: "1", revision: "1" },
    probe: shell("! command -v node"),
  },
  send: async (_input, ctx) => {
    if (journal === undefined) throw new Error("NICEEVAL_E2E_NO_NODE_JOURNAL is required");
    // An instance shared by two Attempts would already contain this file.
    const inside = await ctx.sandbox.runShellOrThrow(
      "set -eu; test ! -e /tmp/used; touch /tmp/used; cat /opt/prepared-token; cat /etc/hostname",
      { signal: ctx.signal },
    );
    const [token, container] = inside.stdout.trim().split(/\s+/u);
    await appendFile(journal, `${JSON.stringify({ token, container })}\n`);
    return { status: "completed", events: [{ type: "message", role: "assistant", text: "prepared" }] };
  },
});
