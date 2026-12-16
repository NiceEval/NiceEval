import { defineExperiment } from "niceeval";
import { claudeCodeAgent } from "niceeval/adapter";
import {
  claudeCodeEmulateApiKey,
  claudeCodeEmulateBaseUrl,
  claudeCodeEmulateModel,
  claudeCodeProviderEnv,
} from "../provider.ts";
import { sandbox } from "../sandbox.ts";

const agent = claudeCodeAgent({
  apiKey: claudeCodeEmulateApiKey,
  baseUrl: claudeCodeEmulateBaseUrl,
  env: claudeCodeProviderEnv,
  skills: [
    { kind: "local", path: "fixtures/skills/e2e-marker" },
    { kind: "local", path: "fixtures/skills/e2e-checklist" },
    { kind: "local", path: "fixtures/skills/e2e-decoy" },
  ],
});

// 同一个 agent 同时装三个互斥 Skill：两条正向 Eval 各选一个，第三个始终作为反选哨兵；
// 普通对话 Eval 则证明一个都没加载。
export default defineExperiment({
  description: "skill:三个互斥本地 Skill 的正选、反选与零加载契约",
  adapter: agent,
  model: claudeCodeEmulateModel,
  sandbox,
  attempts: 1,
  evals: ["skill-used", "skill-checklist", "skill-unused"],
});
