import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ProjectModuleGraph, rootedModuleIdentity } from "../../packages/niceeval/src/runner/module-graph.ts";

let base: string;
let next = 0;
beforeAll(async () => {
  base = await mkdtemp(join(await realpath(tmpdir()), "niceeval-loader-identity-"));
});
afterAll(() => rm(base, { recursive: true, force: true }));

/** Identity of `evals/a.eval.ts` in a new project that has these files. */
async function identify(source: string, files: Record<string, string> = {}) {
  const root = join(base, String(next++), "project");
  const all = { "package.json": `{"type":"module"}`, "evals/a.eval.ts": source, ...files };
  for (const [name, content] of Object.entries(all)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  const graph = new ProjectModuleGraph(root).capture(join(root, "evals/a.eval.ts"));
  return { digest: rootedModuleIdentity(graph, { role: "eval" }), unresolved: graph.unresolved };
}

const evalWith = (top: string, imports = `import * as loaders from "niceeval/loaders";
import { loadCriteria, loadJson, loadPrivate, loadText, loadYaml } from "niceeval/loaders";
`) => `import { defineEval } from "niceeval";
${imports}${top}
export default defineEval({ async test(t) { await t.send("go"); } });
`;

const RENAMED: Record<string, (name: string) => string> = {
  "module URL": (name) => `const text = await loadText(new URL("../data/${name}.txt", import.meta.url));`,
  "project path": (name) => `const text = await loadText("data/${name}.txt");`,
  "constant path": (name) => `const path = "data/${name}.txt"; const text = await loadText(path);`,
  "namespace import": (name) => `const text = await loaders.loadText("data/${name}.txt");`,
  loadJson: (name) => `const rows = await loadJson("data/${name}.txt", (value) => String(value));`,
  loadYaml: (name) => `const rows = await loadYaml("data/${name}.txt", (value) => String(value));`,
};

// @feature docs/feature/replayable-grading/README.md#identity-classification
test.for(Object.entries(RENAMED))("a loader file counts by its content, not its name: %s", async ([, read]) => {
  const first = await identify(evalWith(read("guide")), { "data/guide.txt": "1" });
  expect(first.unresolved).toEqual([]);
  expect(await identify(evalWith(read("renamed")), { "data/renamed.txt": "1" })).toEqual(first);
  expect((await identify(evalWith(read("guide")), { "data/guide.txt": "2" })).digest).not.toBe(first.digest);
});

// @feature docs/feature/replayable-grading/README.md#identity-classification
test.for(["loadCriteria", "loadPrivate"])("a moved %s tree counts by its content and inner names", async (loader) => {
  const tree = (dir: string, file = "a.sh", content = "1") =>
    identify(evalWith(`await ${loader}("${dir}/**");`), { [`${dir}/${file}`]: content });
  const first = await tree("hidden");
  expect(first.unresolved).toEqual([]);
  expect(await tree("moved")).toEqual(first);
  expect((await tree("hidden", "b.sh")).digest).not.toBe(first.digest);
  expect((await tree("hidden", "a.sh", "2")).digest).not.toBe(first.digest);
});

// Fixed digests: a change here reruns or regrades every stored result of the Evals it covers.
const FIXED: Record<string, readonly [source: string, digest: string]> = {
  "no loader": [evalWith(`const expected = "data/guide.txt";`, ""), "ad6c8b6926fcc5f1dceea44c721241ad5e768276e404fc88a84f7e7b0e83dc10"],
  "a path passed to a helper": [
    evalWith(`const read = (name: string) => loadText(\`data/\${name}\`);
const text = await read("guide.txt");`),
    "0dad118858406d209d5791a2f46bb160a76bd83e1c99a0ba03a9c718250e3a1c",
  ],
  "a path that is read again": [
    evalWith(`const path = "data/guide.txt"; const text = await loadText(path); const label = path;`),
    "f3495ca3ce3c49d5068e4b74005d452e552cf05405a4b172f1240ccc4f4f3023",
  ],
  "file names returned by loadCriteria": [evalWith(`const names = await loadCriteria("data/**");`), "ac5354d2c2ce9e5bb128a83c4901934ac6d75d876c665642ce87ce092e164989"],
  "a computed pattern": [evalWith(`const dir = ["data"]; await loadPrivate(\`\${dir[0]}/**\`);`), "81431f5a3e5f121a58025d1e9139d5cbb4d49207205ac533dfeb2c1466da17f1"],
  "a file outside the project": [evalWith(`const text = await loadText("../outside.txt");`), "8bf39ff5c63c2dc2aa5dbe22a2c380801262a2ef3282011c5539077f3e051332"],
  "a missing file": [evalWith(`const text = await loadText("data/missing.txt").catch(() => "");`), "c44625ceb90c7042ddecb56fba11f4c1c84e7708c98b0e156356cadeedd8af9e"],
};

// @feature docs/feature/replayable-grading/README.md#identity-classification
test.for(Object.entries(FIXED))("source identity stays the same and results stay reusable: %s", async ([, [source, digest]]) => {
  const files = { "data/guide.txt": "1", "../outside.txt": "1" };
  expect(await identify(source, files)).toEqual({ digest, unresolved: [] });
});
