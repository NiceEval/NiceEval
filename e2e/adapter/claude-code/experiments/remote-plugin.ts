import { defineExperiment } from "niceeval";
import { claudeCodeAgent } from "niceeval/adapter";
import { shell, uploadDirectory } from "niceeval/sandbox";
import {
  claudeCodeEmulateApiKey,
  claudeCodeEmulateBaseUrl,
  claudeCodeEmulateModel,
  claudeCodeProviderEnv,
} from "../provider.ts";
import { sandbox } from "../sandbox.ts";

const REMOTE_PLUGIN_SRC = "/tmp/niceeval-e2e-remote-plugin-src";
const REMOTE_PLUGIN_WORK = "/tmp/niceeval-e2e-remote-plugin-work";
const REMOTE_PLUGIN_REPO = "/tmp/niceeval-e2e-remote-plugin.git";

const remotePluginSandbox = sandbox
  .before(
    uploadDirectory({
      id: "remote-plugin-source",
      source: new URL("../fixtures/remote-plugin-marketplace/", import.meta.url),
      to: REMOTE_PLUGIN_SRC,
    }),
  )
  .before(
    shell({
      id: "remote-plugin-bare-repo",
      command: [
        "set -eu",
        `rm -rf ${REMOTE_PLUGIN_WORK} ${REMOTE_PLUGIN_REPO}`,
        `cp -R ${REMOTE_PLUGIN_SRC} ${REMOTE_PLUGIN_WORK}`,
        `git -C ${REMOTE_PLUGIN_WORK} init -q -b main`,
        `git -C ${REMOTE_PLUGIN_WORK} config user.name "NiceEval E2E"`,
        `git -C ${REMOTE_PLUGIN_WORK} config user.email "e2e@niceeval.local"`,
        `git -C ${REMOTE_PLUGIN_WORK} add -A`,
        `GIT_AUTHOR_DATE="2026-01-01T00:00:00Z" GIT_COMMITTER_DATE="2026-01-01T00:00:00Z" git -C ${REMOTE_PLUGIN_WORK} commit -q -m "Add frontend-design plugin"`,
        `git -C ${REMOTE_PLUGIN_WORK} tag pinned-v1`,
        `git clone --bare --quiet ${REMOTE_PLUGIN_WORK} ${REMOTE_PLUGIN_REPO}`,
        `rm -rf ${REMOTE_PLUGIN_WORK}`,
      ].join(" && "),
    }),
  );

const agent = claudeCodeAgent({
  apiKey: claudeCodeEmulateApiKey,
  baseUrl: claudeCodeEmulateBaseUrl,
  env: claudeCodeProviderEnv,
  plugins: [
    {
      marketplace: {
        name: "niceeval-remote-e2e",
        source: `file://${REMOTE_PLUGIN_REPO}`,
        ref: "pinned-v1",
      },
      name: "frontend-design",
    },
  ],
});

export default defineExperiment({
  description: "remote-plugin:从钉定 Git bare repo marketplace 安装带 Skill 的 Plugin，并实际加载",
  adapter: agent,
  model: claudeCodeEmulateModel,
  flags: { marketplace: "niceeval-remote-e2e" },
  sandbox: remotePluginSandbox,
  attempts: 1,
  evals: ["remote-plugin"],
});
