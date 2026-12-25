import { defineExperiment } from "niceeval";
import { dockerSandbox, shell } from "niceeval/sandbox";
import { noNodeAgent } from "../agents/no-node-image.ts";

export default defineExperiment({
  description: "concurrent Attempts share one preparation on an image without Node.js",
  adapter: noNodeAgent,
  sandbox: dockerSandbox({
    source: {
      type: "image",
      image: process.env.NICEEVAL_E2E_BEFORE_CACHE_IMAGE ?? "niceeval-e2e/no-node-image",
    },
    user: "root",
    resources: { cpus: 1, memoryBytes: 512 * 1024 ** 2, pidsLimit: 128 },
  }).before(shell({ id: "prepare-token", command: "cat /proc/sys/kernel/random/uuid > /opt/prepared-token" })),
  evals: ["no-node-image"],
  attempts: 3,
  maxConcurrency: 3,
  timeoutMs: 300_000,
});
