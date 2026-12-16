import { defineExperiment } from "niceeval";
import { openCodeAgent } from "niceeval/adapter";
import { EMULATE_API_KEY, EMULATE_BASE_URL, sandbox } from "../sandbox.ts";

const agent = openCodeAgent({
  apiKey: EMULATE_API_KEY,
  baseUrl: EMULATE_BASE_URL,
});

export default defineExperiment({
  description: "opencode: Docker Compose 沙箱内真实 CLI + emulate@0.15.0 离线协议闭环",
  adapter: agent,
  model: "gpt-5.4-mini",
  sandbox,
  evals: ["coding-task/write-and-verify", "session/recall", "usage/tokens"],
  attempts: 1,
});
