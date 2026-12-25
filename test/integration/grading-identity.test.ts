import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import fc from "fast-check";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { experimentHost } from "niceeval/experiment/host";
import { OpenAIProvider } from "niceeval/judge";
import { prepareCurrentTarget } from "../../packages/niceeval/src/experiment/host/current.ts";
import { compareRecordedIdentity, type IdentityRelation } from "../../packages/niceeval/src/runner/identity-comparison.ts";
import type { RunId, Sha256Digest } from "../../packages/niceeval/src/record/model/identifiers.ts";
import { createRecordProject } from "./fixtures/record-harness/project.ts";

const BASE = {
  // Experiment
  model: "model-a",
  flag: "off",
  effort: "low",
  setupCommand: "true",
  judge: "judge-a",
  // Eval, outside test(t)
  fixture: "seed-a",
  ignored: "logs",
  access: "best-effort",
  tag: "smoke",
  owner: "core",
  lifecycle: "none",
  // Eval, inside test(t)
  user: "none",
  rubric: "Names the entry.",
  threshold: "1",
  // Loaded by the Eval
  answer: "42",
  answers: "answers",
};
type Project = typeof BASE;
type Field = keyof Project;

const EXECUTION: Partial<Project> = {
  model: "model-b",
  flag: "on",
  effort: "high",
  setupCommand: "date",
  fixture: "seed-b",
  ignored: "tmp",
  access: "required",
  user: "simulated",
};
const GRADING: Partial<Project> = {
  judge: "judge-b",
  rubric: "Names the entry and its owner.",
  threshold: "0.5",
  answer: "43",
  tag: "nightly",
  owner: "growth",
};
const USERS: Record<string, string> = {
  none: `await t.send("Which entry?")`,
  simulated: `await t.send("Which entry?", { user: "Answer briefly." })`,
  options: `await t.send("Which entry?", options)`,
  handle: `await openUser("Answer briefly.").reply(await t.send("Which entry?"))`,
  destructured: `await user("Answer briefly.").reply(await t.send("Which entry?"))`,
  account: `(await t.sandbox.runCommand("id", [], { user: "root" }), await t.send("Which entry?", { allowFailed: true }))`,
};
const USER_SETUP: Record<string, string> = {
  options: `const options = { user: "Answer briefly." };`,
  handle: `const openUser = t.user;`,
  destructured: `const { user } = t;`,
};
const LIFECYCLES: Record<string, string> = {
  none: "",
  sandboxCallback: `.before(async (sandbox) => { await sandbox.runCommand("true"); })`,
  declaredCallback: `.before(defineSandboxCommand({ id: "seed", revision: "1", inputs: {} }, async (sandbox) => { await sandbox.runCommand("true"); }))`,
  sandboxCleanup: `.after(async (sandbox) => { await sandbox.runCommand("true"); })`,
};

let cwd: string;
let base: Awaited<ReturnType<typeof identify>>;

async function writeProject(project: Project) {
  await Promise.all([
    writeFile(join(cwd, `${project.answers}.json`), JSON.stringify({ answer: project.answer })),
    writeFile(
      join(cwd, "experiments", "runs.ts"),
      `import { defineExperiment } from "niceeval";
import { dockerSandbox, shell } from "niceeval/sandbox";
import agent from "../agent.ts";
export default defineExperiment({
  adapter: agent,
  model: ${JSON.stringify(project.model)},
  reasoningEffort: ${JSON.stringify(project.effort)},
  flags: { feature: ${JSON.stringify(project.flag)} },
  judge: ${JSON.stringify(project.judge)},
  sandbox: dockerSandbox({ source: { type: "image", image: "fixture@sha256:${"a".repeat(64)}" } })
    .before(shell({ id: "setup", command: ${JSON.stringify(project.setupCommand)} })),
  evals: ["graded"],
  attempts: 2,
});
`,
    ),
    writeFile(
      join(cwd, "evals", "graded.eval.ts"),
      `import { defineEval } from "niceeval";
import { equals } from "niceeval/expect";
import { loadJson } from "niceeval/loaders";
import { defineSandboxCommand, sandboxLayer, shell } from "niceeval/sandbox";
const answers = await loadJson("${project.answers}.json", (value) => value);
export default defineEval({
  tags: [${JSON.stringify(project.tag)}],
  metadata: { owner: ${JSON.stringify(project.owner)} },
  diff: { ignore: [${JSON.stringify(project.ignored)}] },
  workspaceAccess: { collection: ${JSON.stringify(project.access)} },
  sandbox: sandboxLayer().before(shell({ id: "fixture", command: ${JSON.stringify(`echo ${project.fixture}`)} }))${LIFECYCLES[project.lifecycle]},
  async test(t) {
    ${USER_SETUP[project.user] ?? ""}
    const turn = ${USERS[project.user]};
    turn.judge(${JSON.stringify(project.rubric)}).gate(${project.threshold});
    t.check(turn.reply, equals(answers.answer));
  },
});
`,
    ),
  ]);
}

const config = { maxConcurrency: 1, judgeProvider: OpenAIProvider({ model: "judge-default" }) };

// The target that every plan starts from, without the cache preview that `--dry` adds.
async function planSlots(judgeProvider = config.judgeProvider) {
  return (
    await Effect.runPromise(prepareCurrentTarget({ cwd, config: { ...config, judgeProvider }, freshImport: true }))
  ).slots;
}

async function currentSlot(changes: Partial<Project> = {}) {
  await writeProject({ ...BASE, ...changes });
  return (await planSlots())[0]!;
}

type Slot = Awaited<ReturnType<typeof currentSlot>>;
/** The comparison that every reader uses, as if `before` had been recorded. */
function compareSlots(before: Slot, after: Slot) {
  const { experimentId, evalId, attempt, executionIdentityDigest, identity, identityManifest: manifest } = before;
  const runId = "recorded" as RunId;
  const compared = Effect.runSync(
    compareRecordedIdentity({
      current: after,
      currentContext: undefined,
      recorded: {
        ...{ runId, experimentId, evalId, attempt, context: undefined, executionIdentityDigest },
        grading: { runId, gradingIdentityDigest: identity.grading as Sha256Digest },
      },
      readInputs: () => Effect.succeed({ manifest, context: undefined, sourceHashes: undefined }),
    }),
  );
  const named = (relation: IdentityRelation) => (relation.kind === "same" ? { kind: "match" as const } : relation.explanation);
  return { execution: named(compared.execution), grading: named(compared.grading) };
}

const identify = async (changes?: Partial<Project>) => (await currentSlot(changes)).identity;

beforeAll(async () => {
  // The platform is part of the identity. Without this, planning asks a Docker daemon, found through HOME.
  vi.stubEnv("DOCKER_DEFAULT_PLATFORM", "linux/amd64");
  cwd = await mkdtemp(join(await realpath(tmpdir()), "niceeval-grading-identity-"));
  await Promise.all(["evals", "experiments"].map((dir) => mkdir(join(cwd, dir))));
  await Promise.all([
    writeFile(join(cwd, "package.json"), JSON.stringify({ name: "graded", private: true, type: "module" })),
    writeFile(
      join(cwd, "agent.ts"),
      `import { defineSandboxAgent } from "niceeval/adapter";
import { shell } from "niceeval/sandbox";
export default defineSandboxAgent({
  name: "scripted",
  install: { identity: { agent: "scripted", version: "1", revision: "1" }, probe: shell("true") },
  send: async () => ({ status: "completed", events: [] }),
});
`,
    ),
  ]);
  base = await identify();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (cwd) await rm(cwd, { recursive: true, force: true });
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test.for(Object.entries({ ...EXECUTION, ...GRADING }))("a changed %s moves the identity that owns it", async ([field, value]) => {
  const next = await identify({ [field]: value });
  if (field in EXECUTION) expect(next.execution).not.toBe(base.execution);
  else {
    expect(next.execution).toBe(base.execution);
    expect(next.grading).not.toBe(base.grading);
  }
});

/** Fields that may read the host, because the value they give moves an identity while the source stays the same. */
const HOST_FIELDS: Record<string, { readonly fields: string; readonly template?: true; readonly owner?: "grading" }> = {
  command: { fields: `sandbox: sandboxLayer().before(shell({ id: "a", command: "echo " + host })),` },
  "command environment": { fields: `sandbox: sandboxLayer().before(shell({ id: "a", command: "true", env: { HOST: host } })),` },
  "written text": { fields: `sandbox: sandboxLayer().before(writeText({ id: "a", path: "a", text: host })),` },
  "cleanup command": { fields: `sandbox: sandboxLayer().after(shell.after({ id: "a", command: "echo " + host })),` },
  image: { template: true, fields: `sandbox: dockerSandbox({ source: { type: "image", image: host } }),` },
  user: { template: true, fields: `sandbox: dockerSandbox({ source: { type: "image", image: "a" }, user: host }),` },
  "build argument": {
    template: true,
    fields: `sandbox: dockerSandbox({ source: { type: "dockerfile", context: "../context", buildArgs: { HOST: host } } }),`,
  },
  "build context": {
    template: true,
    fields: `sandbox: dockerSandbox({ source: { type: "dockerfile", context: "../context", buildArgs: {} } }),`,
  },
  diff: { fields: `diff: { ignore: [host] },` },
  "workspace access": { fields: `workspaceAccess: { collection: host === "one" ? "required" : "best-effort" },` },
  tags: { fields: `tags: [host],`, owner: "grading" },
  metadata: { fields: `metadata: { host },`, owner: "grading" },
  judge: { fields: `judge: OpenAIProvider({ model: host, baseUrl: "http://" + host }),`, owner: "grading" },
};
// @feature docs/feature/replayable-grading/architecture.md#test-reach
test.for(Object.entries(HOST_FIELDS))("a %s read from the host moves an identity", async ([, { fields, template, owner }], { onTestFinished }) => {
  onTestFinished(() => {
    vi.stubEnv("GRADED_HOST", undefined);
  });
  await mkdir(join(cwd, "context"), { recursive: true });
  await writeProject(BASE);
  const experiment = join(cwd, "experiments", "runs.ts");
  if (template) await writeFile(experiment, `import { defineExperiment } from "niceeval";
import agent from "../agent.ts";
export default defineExperiment({ adapter: agent, evals: ["graded"], attempts: 1 });`);
  await writeFile(join(cwd, "evals", "graded.eval.ts"), `import { defineEval } from "niceeval";
import { OpenAIProvider } from "niceeval/judge";
import { dockerSandbox, sandboxLayer, shell, writeText } from "niceeval/sandbox";
const host = process.env.GRADED_HOST;
export default defineEval({ ${fields} async test(t) { await t.send("go"); } });`);
  const read = async (host: string) => {
    vi.stubEnv("GRADED_HOST", host);
    await writeFile(join(cwd, "context", "Dockerfile"), `FROM scratch\nLABEL host=${host}\n`);
    return (await planSlots())[0]!.identity;
  };
  const [one, two, again] = [await read("one"), await read("two"), await read("one")];
  expect(again).toEqual(one);
  expect(two.execution === one.execution).toBe(owner === "grading");
  if (owner === "grading") expect(two.grading).not.toBe(one.grading);
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("renaming a loaded file moves neither identity", async () => {
  expect(await identify({ answers: "renamed" })).toEqual(base);
  expect((await identify({ answers: "renamed", answer: "43" })).grading).not.toBe(base.grading);
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("combined changes never cancel out, and undoing them restores both identities", async () => {
  const all = { ...EXECUTION, ...GRADING };
  await fc.assert(
    fc.asyncProperty(fc.subarray(Object.keys(all) as Field[], { minLength: 1 }), async (fields) => {
      const next = await identify(Object.fromEntries(fields.map((field) => [field, all[field]])));
      expect(next.execution !== base.execution).toBe(fields.some((field) => field in EXECUTION));
      expect([next.execution, next.grading]).not.toEqual([base.execution, base.grading]);
      if (fields.some((field) => field in GRADING)) expect(next.grading).not.toBe(base.grading);
    }),
    { numRuns: 8, seed: 20261224 },
  );
  expect(await identify()).toEqual(base);
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test.for(Object.keys(USERS))("a new Judge model reruns an Eval only when it writes user replies (%s)", async (user) => {
  const before = await currentSlot({ user });
  const after = await currentSlot({ user, judge: "judge-b" });
  const { execution, grading } = compareSlots(before, after);
  const named = { kind: "changed", deltas: [{ selector: "config:judgeRuntime.model" }] };
  expect(grading).toMatchObject(named);
  expect(execution).toMatchObject(user === "none" || user === "account" ? { kind: "match" } : named);
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("Judge settings move the identities they affect, and secrets move none", async () => {
  const settings = {
    contextWindow: 8_192,
    headers: { "x-team": "first" },
    headersEnv: { "x-route": "ROUTE" },
    timeoutMs: 1_000,
    apiKeyEnv: "OTHER_KEY",
  };
  const plan = async (user: string, options: object = {}) => {
    await writeProject({ ...BASE, user });
    return (await planSlots(OpenAIProvider({ model: "judge-default", ...options })))[0]!.identity;
  };
  for (const user of ["none", "simulated"]) {
    const before = await plan(user);
    for (const [name, value] of Object.entries(settings)) {
      const after = await plan(user, { [name]: value });
      const writesReplies = user === "simulated" && name !== "timeoutMs" && name !== "apiKeyEnv";
      expect({ user, name, execution: after.execution !== before.execution }).toEqual({
        user,
        name,
        execution: writesReplies,
      });
      expect(after.grading).not.toBe(before.grading);
    }
    expect(await plan(user, { headers: { "x-team": "second" } })).toEqual(
      await plan(user, { headers: settings.headers }),
    );
  }
});

// @feature docs/feature/experiments/README.md#partial-reuse
test("planning an unchanged project again gives every position the same identity", async () => {
  const all = { ...EXECUTION, ...GRADING };
  await fc.assert(
    fc.asyncProperty(
      fc.subarray(Object.keys(all) as Field[]),
      fc.constantFrom(...Object.keys(LIFECYCLES)),
      async (fields, lifecycle) => {
        await writeProject({ ...BASE, ...Object.fromEntries(fields.map((field) => [field, all[field]])), lifecycle });
        const identities = async () =>
          (await planSlots()).map(({ attempt, executionIdentityDigest, identity, identityManifest }) => ({
            attempt,
            executionIdentityDigest,
            identity,
            identityManifest,
          }));
        const first = await identities();
        expect(first).toHaveLength(2);
        expect(await identities()).toEqual(first);
      },
    ),
    { numRuns: 6, seed: 20261224 },
  );
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("the public plan reports both identities", async ({ onTestFinished }) => {
  const cwd = await createRecordProject("niceeval-plan-identity-", { held: false });
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const target = await Effect.runPromise(prepareCurrentTarget({ cwd, config, freshImport: true }));
  const result = await Effect.runPromise(
    experimentHost.invocation.plan({ cwd, experimentSelector: "runs", config, preview: true, overrides: {} }),
  );
  if (result.status !== "ready" || !result.dry) throw new Error(JSON.stringify(result));
  expect(result.dry.slots.map((slot) => slot.target.identity)).toEqual([target.slots[0]!.identity]);
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("an Eval with an opaque lifecycle function runs again when its source changes", async () => {
  for (const lifecycle of Object.keys(LIFECYCLES)) {
    const before = await identify({ lifecycle });
    const after = await identify({ lifecycle, rubric: GRADING.rubric! });
    expect({ lifecycle, runs: after.execution !== before.execution }).toEqual({
      lifecycle,
      runs: lifecycle !== "none",
    });
    expect(after.grading).not.toBe(before.grading);
  }
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("a difference is named under the identity it belongs to", async () => {
  const compare = async (from: Partial<Project>, to: Partial<Project>) => {
    const { execution, grading } = compareSlots(await currentSlot(from), await currentSlot(to));
    const names = (result: typeof execution) =>
      result.kind === "changed" ? result.deltas.map((delta) => delta.selector) : result.kind;
    return { execution: names(execution), grading: names(grading) };
  };
  expect(await compare({}, {})).toEqual({ execution: "match", grading: "match" });
  expect(await compare({}, { judge: "judge-b" })).toEqual({
    execution: "match",
    grading: ["config:judgeRuntime.model"],
  });
  expect(await compare({}, { model: "model-b", rubric: GRADING.rubric! })).toEqual({
    execution: ["config:model"],
    grading: ["source:evals/graded.eval.ts"],
  });
  expect(await compare({}, { ignored: "tmp", answer: "43" })).toEqual({
    execution: ["eval:diff"],
    grading: ["source:evals/graded.eval.ts", "data:answers.json"],
  });
  const lifecycle = "sandboxCallback";
  expect(await compare({ lifecycle }, { lifecycle, answer: "43" })).toEqual({
    execution: ["data:answers.json"],
    grading: ["data:answers.json"],
  });
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test("a difference without a name is reported as unknown, never as none", async () => {
  const after = await currentSlot({ rubric: GRADING.rubric! });
  const before = await currentSlot({});
  const unnamed = { ...before.identityManifest!, source: after.identityManifest!.source };
  const deltas = (slot: Slot) => {
    const { grading } = compareSlots(slot, after);
    return grading.kind === "changed" ? grading.deltas : grading;
  };
  expect(deltas({ ...before, identityManifest: unnamed })).toEqual([{ selector: "graph:eval", kind: "unknown" }]);
  const { digests: _digests, ...withoutDigests } = unnamed;
  expect(deltas({ ...before, identityManifest: withoutDigests })).toEqual([{ selector: "graph:eval", kind: "unknown" }]);
});
