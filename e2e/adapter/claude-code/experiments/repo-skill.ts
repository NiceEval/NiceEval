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

const REPO_SKILL_SRC = "/tmp/niceeval-e2e-repo-skill-src";
const REPO_SKILL_WORK = "/tmp/niceeval-e2e-repo-skill-work";
const REPO_SKILL_REPO = "/tmp/niceeval-e2e-repo-skill.git";

const repoSkillSandbox = sandbox
  .before(
    uploadDirectory({
      id: "repo-skill-source",
      source: new URL("../fixtures/repo-skill/", import.meta.url),
      to: REPO_SKILL_SRC,
    }),
  )
  .before(
    shell({
      id: "repo-skill-bare-repo",
      command: [
        "set -eu",
        `rm -rf ${REPO_SKILL_WORK} ${REPO_SKILL_REPO}`,
        `cp -R ${REPO_SKILL_SRC} ${REPO_SKILL_WORK}`,
        `git -C ${REPO_SKILL_WORK} init -q -b main`,
        `git -C ${REPO_SKILL_WORK} config user.name "NiceEval E2E"`,
        `git -C ${REPO_SKILL_WORK} config user.email "e2e@niceeval.local"`,
        `git -C ${REPO_SKILL_WORK} add -A`,
        `GIT_AUTHOR_DATE="2026-01-01T00:00:00Z" GIT_COMMITTER_DATE="2026-01-01T00:00:00Z" git -C ${REPO_SKILL_WORK} commit -q -m "Add calibre and decoy skills"`,
        `git -C ${REPO_SKILL_WORK} tag pinned-v1`,
        `git clone --bare --quiet ${REPO_SKILL_WORK} ${REPO_SKILL_REPO}`,
        `rm -rf ${REPO_SKILL_WORK}`,
      ].join(" && "),
    }),
  );

const agent = claudeCodeAgent({
  apiKey: claudeCodeEmulateApiKey,
  baseUrl: claudeCodeEmulateBaseUrl,
  env: claudeCodeProviderEnv,
  skills: [
    {
      kind: "repo",
      source: `file://${REPO_SKILL_REPO}`,
      ref: "pinned-v1",
      skills: ["calibre"],
    },
  ],
});

export default defineExperiment({
  description: "repo-skill:从钉定本地 Git bare repo 安装 calibre Skill，并由 Claude 原生发现",
  adapter: agent,
  model: claudeCodeEmulateModel,
  sandbox: repoSkillSandbox,
  attempts: 1,
  evals: ["repo-skill"],
});
