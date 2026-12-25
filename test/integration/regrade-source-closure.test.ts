import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ProjectModuleGraph } from "../../packages/niceeval/src/runner/module-graph.ts";
import { freshImportModule } from "../../packages/niceeval/src/fresh-import.ts";
import { discoverExperiments } from "../../packages/niceeval/src/runner/discover.ts";
import { agentModulePaths } from "../../packages/niceeval/src/runner/experiment-modules.ts";
import {
  MUTATING_MEMBERS,
  PURE_GLOBALS,
  PURE_MEMBERS,
  RUNTIME_MEMBERS,
} from "../../packages/niceeval/src/runner/regrade/pure-names.ts";
import { sourceClosureIssues } from "../../packages/niceeval/src/runner/regrade/source-closure.ts";

let root: string;
let next = 0;
beforeAll(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "niceeval-source-closure-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

type Files = Record<string, string>;
async function issues(files: Files, agentModules: readonly string[] = []) {
  const cwd = join(root, String(next++));
  await mkdir(cwd);
  for (const [name, content] of Object.entries({ "package.json": `{"type":"module"}`, ...files })) {
    await mkdir(dirname(join(cwd, name)), { recursive: true });
    await writeFile(join(cwd, name), content);
  }
  const graph = new ProjectModuleGraph(cwd);
  const loaded = Object.keys(files)
    .filter((name) => name.endsWith(".eval.ts") || name === "eval-group.ts")
    .map((name) => graph.capture(join(cwd, name)));
  const projection = graph.capture(join(cwd, "a.eval.ts"));
  return sourceClosureIssues(projection, new Set(agentModules.map((name) => join(cwd, name))), loaded);
}

const HEAD = `import { defineEval } from "niceeval";
import { equals, satisfies } from "niceeval/expect";
`;
/** An Eval with `top` at module level and `body` inside test(t). */
const evalWith = (body: string, top = "") =>
  `${HEAD}${top}
export default defineEval({ async test(t) {
const turn = await t.send("go");
const data = turn.data;
${body}
t.check(turn.reply, equals("ok"));
} });`;

// Each line reads something that replay cannot give back, by a route that avoids the obvious name.
const BODIES: Record<string, string> = {
  "Date.now": `t.check(Date.now(), equals(1));`,
  "new Date": `t.check(new Date().getFullYear(), equals(2026));`,
  "escaped identifier": `t.check(D\\u0061te.now(), equals(1));`,
  "typeof host global": `t.check(typeof window, equals("undefined"));`,
  "Math.random": `t.check(Math.random(), equals(1));`,
  "Math string key": `t.check(Math["random"](), equals(1));`,
  "Math template key": "t.check(Math[`random`](), equals(1));",
  "Math joined key": `t.check(Math["ran" + "dom"](), equals(1));`,
  "Math constant key": `const key = "random"; t.check(Math[key](), equals(1));`,
  "Math reassigned key": `let key = "abs"; key = data; t.check(Math[key](1), equals(1));`,
  "Math alias": `const M = Math; t.check(M.random(), equals(1));`,
  "Math destructured": `const { random } = Math; t.check(random(), equals(1));`,
  "Math destructured under another name": `const { random: abs } = Math; t.check(abs(), equals(1));`,
  "Math destructured by string": `const { "random": abs } = Math; t.check(abs(), equals(1));`,
  "Math destructured by computed name": `const { [data]: abs } = Math; t.check(abs(), equals(1));`,
  "Math destructured in a parameter": `(({ random }) => t.check(random(), equals(1)))(Math);`,
  "Math destructured by assignment": `let f; ({ random: f } = Math); t.check(f(), equals(1));`,
  "global object": `t.check(globalThis.Date.now(), equals(1));`,
  "global object by this": `t.check((function () { return this; })().Date.now(), equals(1));`,
  "global object by a method's this": `const o = { get() { return this; } }; const get = o.get; t.check(get(), equals(1));`,
  "global object at the top": `const f = () => this; t.check(f(), equals(1));`,
  "indirect eval": `t.check((0, eval)("Date.now()"), equals(1));`,
  "Function": `t.check(Function("return Date.now()")(), equals(1));`,
  "constructor chain": `t.check((() => {}).constructor("return Date.now()")(), equals(1));`,
  "constructor by string": `t.check((() => {})["constructor"]("return Date.now()")(), equals(1));`,
  "constructor by data": `t.check((() => {})[data]("return Date.now()")(), equals(1));`,
  "constructor by array item": `const keys = ["constructor"]; t.check((() => {})[keys[0]]("return Date.now()")(), equals(1));`,
  "constructor by loop": `for (const k of ["constructor"]) t.check((() => {})[k]("return 1")(), equals(1));`,
  "constructor by object key": `for (const k in data) t.check((() => {})[k]("return 1")(), equals(1));`,
  "constructor by a default": `const { constructor: F } = () => {}; t.check(F("return 1")(), equals(1));`,
  "constructor by optional chain": `t.check((() => {})?.constructor?.("return Date.now()")(), equals(1));`,
  "constructor through a type cast": `t.check(((() => {}) as any)["constructor"]("return 1")(), equals(1));`,
  "constructor by prototype": `t.check(Object.getPrototypeOf(async () => {}).constructor, equals(1));`,
  "constructor by descriptor": `t.check(Object.getOwnPropertyDescriptor(Math, "random").value(), equals(1));`,
  "constructor by __proto__": `t.check((async () => {}).__proto__, equals(1));`,
  "constructor by legacy lookup": `t.check(({}).__lookupGetter__("__proto__"), equals(1));`,
  "Reflect": `t.check(Reflect.get(Math, "random")(), equals(1));`,
  "Proxy": `t.check(new Proxy({}, {}), equals(1));`,
  "dynamic import": `const { randomUUID } = await import("node:crypto"); t.check(randomUUID(), equals(1));`,
  "dynamic import of a computed name": `const m = await import(data); t.check(m, equals(1));`,
  "require": `t.check(require("node:os").hostname(), equals(1));`,
  "module": `t.check(module.require("node:os"), equals(1));`,
  "process.env": `t.check(process.env.HOME, equals("x"));`,
  "fetch": `await fetch("http://localhost");`,
  "crypto": `t.check(crypto.randomUUID(), equals(1));`,
  "performance": `t.check(performance.now(), equals(1));`,
  "timer": `await new Promise((resolve) => setTimeout(resolve, 1));`,
  "microtask": `queueMicrotask(() => {});`,
  "structuredClone": `t.check(structuredClone(data), equals(1));`,
  "WeakRef": `t.check(new WeakRef({}).deref(), equals(1));`,
  "FinalizationRegistry": `new FinalizationRegistry(() => {});`,
  "SharedArrayBuffer": `new SharedArrayBuffer(1);`,
  "Promise.race": `t.check(await Promise.race([1, 2]), equals(1));`,
  "Promise.any": `t.check(await Promise.any([1, 2]), equals(1));`,
  "Promise destructured": `const { race } = Promise; t.check(race, equals(1));`,
  "Intl": `t.check(new Intl.NumberFormat().format(1), equals("1"));`,
  "toLocaleString": `t.check((1234).toLocaleString(), equals("1,234"));`,
  "toLocaleString by string": `t.check((1234)["toLocaleString"](), equals("1,234"));`,
  "toLocaleUpperCase": `t.check("i".toLocaleUpperCase(), equals("I"));`,
  "localeCompare": `t.check(["b", "a"].toSorted((a, b) => a.localeCompare(b)), equals([]));`,
  "Error.stack": `t.check(new Error("x").stack, equals(1));`,
  "stack destructured": `const { stack } = new Error("x"); t.check(stack, equals(1));`,
  "stack hook": `Error.prepareStackTrace = (_, sites) => sites;`,
  "captureStackTrace": `const o = {}; Error.captureStackTrace(o); t.check(o, equals(1));`,
  "function caller": `function f() { return f.caller; } t.check(f(), equals(1));`,
  "arguments": `(function () { t.check(arguments.length, equals(1)); })();`,
  "last RegExp match": `t.check(RegExp.$1, equals("x"));`,
  "last RegExp match by alias": `const R = RegExp; t.check(R.input, equals("x"));`,
  "pooled buffer memory": `t.check((await t.sandbox.readBytes("a")).buffer, equals(1));`,
  "module location": `t.check(import.meta.dirname, equals("/x"));`,
  "module location by url": `const here = new URL("./x", import.meta.url); t.check(here.href, equals("/x"));`,
  "module location in a message": `await t.send(import.meta.url);`,
  "import.meta as a value": `const meta = import.meta; t.check(meta, equals(1));`,
  "undeclared assignment": `leaked = 1;`,
  "console": `console.log("x");`,
  "with a using declaration": `using handle = data;`,
};

const TOPS: Record<string, readonly [top: string, body: string]> = {
  "module counter": [`let runs = 0;`, `runs += 1; t.check(runs, equals(1));`],
  "module counter by update": [`let runs = 0;`, `t.check(++runs, equals(1));`],
  "module counter by destructuring": [`let last;`, `[last] = [turn.reply]; t.check(last, equals(1));`],
  "module counter by loop": [`let last;`, `for (last of [1, 2]);`],
  "module var": [`var runs = 0;`, `runs++;`],
  "module array": [`const seen = [];`, `seen.push(turn.reply); t.check(seen.length, equals(1));`],
  "module array by index": [`const seen = [0];`, `seen[0] += 1;`],
  "module array by length": [`const seen = [0];`, `seen.length = 0;`],
  "module array by alias": [`const seen = [];`, `const list = seen; list.push(1);`],
  "module array by reassigned local": [`const seen = [];`, `let list = []; list = seen; list.push(1);`],
  "module array inside a new object": [`const seen = [];`, `const box = { seen }; box.seen.push(1);`],
  "module array by parameter": [`const seen = []; function add(list) { list.push(1); }`, `add(seen);`],
  "module array by borrowed method": [`const seen = [];`, `[].push.call(seen, 1);`],
  "module array by detached method": [`const seen = [];`, `const { push } = []; push.call(seen, 1);`],
  "module array by sort": [`const seen = [2, 1];`, `t.check(seen.sort()[0], equals(1));`],
  "module item": [`const rows = [{ n: 0 }];`, `const row = rows[0]; row.n++;`],
  "module item by loop": [`const rows = [{ n: 0 }];`, `for (const row of rows) row.n++;`],
  "module item by callback": [`const rows = [{ n: 0 }];`, `rows.forEach((row) => { row.n++; });`],
  "module object by delete": [`const o = { a: 1 };`, `delete o.a;`],
  "module object by assign": [`const o = {};`, `Object.assign(o, { a: 1 });`],
  "module object by assign alias": [`const o = {};`, `const { assign } = Object; assign(o, { a: 1 });`],
  "module object by detached assign": [`const o = {};`, `const put = Object.assign; put(o, { a: 1 });`],
  "module memory by a view": [`const mem = new ArrayBuffer(8);`, `const view = new Uint8Array(mem); view[0] = 1;`],
  "module memory by a buffer": [`import { Buffer } from "node:buffer";\nconst mem = new ArrayBuffer(8);`, `Buffer.from(mem).fill(1);`],
  "module object by Object()": [`const o = {};`, `new Object(o).a = 1;`],
  "module factory by call": [`function make() { let n = 0; return () => ++n; }\nconst count = make.call(null);`, `count();`],
  "module factory by bind": [`function make() { let n = 0; return () => ++n; }\nconst count = [0].map(make.bind(null))[0];`, `count();`],
  "module factory by reviver": [`function make() { let n = 0; return () => ++n; }\nconst count = JSON.parse("1", make);`, `count();`],
  "module factory by getter": [`const o = { get count() { let n = 0; return () => ++n; } };\nconst { count } = o;`, `count();`],
  "module map": [`const cache = new Map();`, `cache.set("a", 1);`],
  "module weak map": [`const cache = new WeakMap();`, `cache.set(t, 1);`],
  "module class field": [`class Counter { static n = 0; }`, `Counter.n++;`],
  "module instance": [`class Counter { n = 0; add() { return ++this.n; } }\nconst c = new Counter();`, `t.check(c.add(), equals(1));`],
  "private field": [`class Counter { #n = 0; add() { return ++this.#n; } }`, `t.check(new Counter().add(), equals(1));`],
  "function property": [`function f() {}`, `f.count = 1;`],
  "module closure": [`const count = (() => { let n = 0; return () => ++n; })();`, `t.check(count(), equals(1));`],
  "module factory": [`function make() { let n = 0; return () => ++n; }\nconst count = make();`, `t.check(count(), equals(1));`],
  "module factory by callback": [`const make = () => { let n = 0; return () => ++n; };\nconst [count] = [0].map(make);`, `count();`],
  "module inline callback": [`const [count] = [0].map(() => { let n = 0; return () => ++n; });`, `count();`],
  "module tag": [`const make = () => { let n = 0; return () => ++n; };\nconst count = make\`\`;`, `count();`],
  "module iterator": [`const items = [1, 2].values();`, `for (const item of items) { t.check(item, equals(1)); break; }`],
  "module generator": [`function* g() { yield 1; }\nconst items = g();`, `t.check([...items], equals([1]));`],
  "module global RegExp": [`const word = /a/g;`, `t.check(word.test("a"), equals(true));`],
  "module sticky RegExp in an object": [`const words = { a: /a/y };`, `t.check("a".replace(words.a, "b"), equals("b"));`],
  "module built RegExp": [`const word = new RegExp("a", "g");`, `t.check(word.test("a"), equals(true));`],
  "module promise": [`const ready = new Promise((resolve) => resolve(1));`, `t.check(await ready, equals(1));`],
  "implicit iterator": [`const o = { *[Symbol.iterator]() { let n = 0; yield () => ++n; } };\nconst [count] = o;`, `count();`],
  "implicit then": [`const o = { then(done) { let n = 0; done({ next: () => ++n }); } };\nconst c = await o;`, `c.next();`],
  "implicit toString": [`const o = { toString() { return "a"; } };`, "t.check(`${o}`, equals('a'));"],
  "own map method": [`const shared = [];\nconst box = { map() { return shared; } };`, `box.map().push(1);`],
  "ambient global": [`declare const hostClock: { now(): number };`, `t.check(hostClock, equals(1));`],
  "shadow in another scope": [`{ let process = 1; }`, `t.check(process, equals(1));`],
  "shadowed global": [``, `const Date = { now: () => 1 }; t.check(Date.now(), equals(1));`],
  "file system": [`import { readFileSync } from "node:fs";`, `t.check(readFileSync("x", "utf8"), equals(1));`],
  "bare built-in module": [`import assert from "assert";`, `assert(true);`],
  "side-effect import": [`import "node:os";`, ``],
  "package": [`import yaml from "yaml";`, `t.check(yaml, equals(1));`],
  "working directory": [`import { resolve } from "node:path";`, `t.check(resolve("a"), equals("/a"));`],
  "working directory by namespace": [`import * as path from "node:path";`, `t.check(path.resolve("a"), equals("/a"));`],
  "working directory by default": [`import path from "node:path";`, `t.check(path.relative("a", "/b"), equals("/a"));`],
  "working directory by nested object": [`import path from "node:path";`, `t.check(path.posix.resolve("a"), equals("/a"));`],
  "module object as a value": [`import * as path from "node:path";`, `const p = path; t.check(p.resolve("a"), equals("/a"));`],
  "module object destructured": [`import path from "node:path";`, `const { resolve } = path; t.check(resolve("a"), equals(1));`],
  "module object by computed name": [`import * as path from "node:path";`, `t.check(path[data]("a"), equals(1));`],
  "inspection": [`import { inspect } from "node:util";`, `t.check(inspect(new Error("x")), equals(1));`],
  "uninitialized memory": [`import { Buffer } from "node:buffer";`, `t.check(Buffer.allocUnsafe(8).toString("hex"), equals(1));`],
  "assertion text": [`import assert from "node:assert";`, `try { assert.equal(1, 2); } catch (error) { t.check(error.message, equals(1)); }`],
  "assertion text by promise": [`import assert from "node:assert";`, `await Promise.reject(1).catch((e) => t.check(e.message, equals(1)));`],
  "NiceEval Adapter tools": [`import { resolveEnvCredential } from "niceeval/adapter";`, `t.check(resolveEnvCredential, equals(1));`],
  "all of NiceEval": [`import * as niceeval from "niceeval/sandbox";`, `t.check(niceeval, equals(1));`],
  "unlisted NiceEval name": [`import { resolveFloatingImageTag } from "niceeval/sandbox";`, `t.check(resolveFloatingImageTag, equals(1));`],
  "re-export": [`export * from "node:os";`, ``],
  "namespace": [`namespace Box { export let n = 0; }`, `Box.n++;`],
  "import equals": [`import os = require("node:os");`, `t.check(os.hostname(), equals(1));`],
};

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
describe("source that reads anything outside the recording is not replayed", () => {
  test.for(Object.entries(BODIES))("in test(t): %s", async ([, body]) => {
    expect(await issues({ "a.eval.ts": evalWith(body) })).not.toEqual([]);
  });
  test.for(Object.entries(TOPS))("across the module: %s", async ([, [top, body]]) => {
    expect(await issues({ "a.eval.ts": evalWith(body, top), "node_modules/yaml/package.json": `{"name":"yaml","main":"i.js"}`, "node_modules/yaml/i.js": "" })).not.toEqual([]);
  });
});

/** Every kind of outside input, by each way to reach it that hides the plain call. `helper` lives in another module. */
const OUTSIDE = {
  time: {
    alias: `const Clock = Date; t.check(Clock.now(), equals(1));`,
    destructured: `const { now } = Date; t.check(now(), equals(1));`,
    helper: `export const read = () => new Date().toISOString();`,
    imported: `const { performance: p } = await import("node:perf_hooks"); t.check(p.now(), equals(1));`,
  },
  randomness: {
    alias: `const dice = Math.random; t.check(dice(), equals(1));`,
    destructured: `const { random: abs } = Math; t.check(abs(), equals(1));`,
    helper: `import { randomInt as pick } from "node:crypto"; export const read = () => pick(9);`,
    imported: `const c = await import("node:crypto"); t.check(c.randomInt(9), equals(1));`,
  },
  network: {
    alias: `const get = fetch; await get("http://localhost");`,
    destructured: `const { fetch: get } = globalThis; await get("http://localhost");`,
    helper: `import { get } from "node:http"; export const read = () => get("http://localhost");`,
    imported: `const { connect } = await import("node:net"); connect(1);`,
  },
  "local files": {
    alias: `const load = require; t.check(load("node:fs").readFileSync("x"), equals(1));`,
    destructured: `const { readFileSync } = process.getBuiltinModule("node:fs"); t.check(readFileSync("x"), equals(1));`,
    helper: `import { readFile as open } from "node:fs/promises"; export const read = () => open("x", "utf8");`,
    imported: `const { readFile } = await import("node:fs/promises"); t.check(await readFile("x"), equals(1));`,
  },
  process: {
    alias: `const host = process; t.check(host.env.HOME, equals(1));`,
    destructured: `const { env: { HOME } } = process; t.check(HOME, equals(1));`,
    helper: `import { execSync } from "node:child_process"; export const read = () => execSync("date");`,
    imported: `const { hostname } = await import("node:os"); t.check(hostname(), equals(1));`,
  },
};
// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
describe.for(Object.entries(OUTSIDE))("%s", ([, { alias, destructured, helper, imported }]) => {
  test.for([["alias", alias], ["destructuring", destructured], ["dynamic import", imported]])("by %s", async ([, body]) => {
    const found = await issues({ "a.eval.ts": evalWith(body!) });
    expect(new Set(found.map(({ code, source }) => `${code} ${source.path}:${source.line}`))).toEqual(new Set(["source-not-closed a.eval.ts:7"]));
  });
  test.for([
    ["a helper module", evalWith(`t.check(read(), equals(1));`, `import { read } from "./helper.ts";`)],
    ["a helper module loaded by the test", evalWith(`const { read } = await import("./helper.ts"); t.check(read(), equals(1));`)],
    ["a re-export", evalWith(`t.check(value(), equals(1));`, `import { read as value } from "./index.ts";`)],
  ])("by %s", async ([, entry]) => {
    const found = await issues({ "a.eval.ts": entry!, "helper.ts": helper, "index.ts": `export { read } from "./helper.ts";` });
    expect(found.map(({ code, source }) => [code, source.path])).toContainEqual(["source-not-closed", "helper.ts"]);
  });
});

const CLOSED: Record<string, readonly [top: string, body: string]> = {
  "messages, checks and local data": [
    `const EXPECTED = [{ word: "a", at: 1 }, { word: "b", at: 2 }];\nconst total = EXPECTED.map((row) => row.at).join(",");`,
    `const found = []; let hits = 0;
     for (let i = 0; i < EXPECTED.length; i++) { const row = EXPECTED[i]; if (turn.reply.includes(row.word)) { found.push(row.word); hits++; } }
     let kept = found.filter((word) => word !== ""); kept = kept.sort(); kept.push("c");
     const sorted = [...found].sort((a, b) => (a < b ? -1 : 1));
     const byWord = new Map(); for (const row of EXPECTED) byWord.set(row.word, row.at);
     t.check(sorted, equals(["a"])); t.check(hits, equals(total.length)); t.check(byWord.get("a"), equals(1));`,
  ],
  "helpers, destructuring and patterns": [
    `const pattern = /order-(\\d+)/u;
     type Order = { id: string };
     interface Row { readonly n: number }
     function orderId(reply: string): Order | undefined { const [, id = ""] = pattern.exec(reply) ?? []; return id ? { id } : undefined; }
     const pick = <T,>({ id, ...rest }: Order & T) => ({ id, rest });`,
    `const order = orderId(turn.reply)!; const { id } = pick(order); t.check(id satisfies string, equals("1"));
     t.check(turn.toolCalls.filter((call) => call.input?.path === "a").length, equals(1));
     t.check(turn.toolCalls.map((call, i) => [i, turn.toolCalls[i]?.name]), equals([]));`,
  ],
  "loaders, uploads and Judges": [
    `import { loadJson, loadText } from "niceeval/loaders";
     import { defineJudge } from "niceeval/expect";
     import { fileURLToPath } from "node:url";
     const rows = await loadJson(new URL("./rows.json", import.meta.url), (value) => value);
     const guide = await loadText("guide.md");
     const clear = defineJudge({ rubric: \`Follows: \${guide}\` });`,
    `await t.sandbox.uploadFile(new URL("./x.txt", import.meta.url), "x.txt");
     await t.sandbox.uploadDirectory(fileURLToPath(new URL("./dir", import.meta.url)), "dir");
     const result = await t.sandbox.runCommand("cat", ["x.txt"]);
     t.check(JSON.parse(result.stdout).rows, equals(rows)); t.check(turn.reply, clear).gate(1);`,
  ],
  "assertions without reading their text": [
    `import assert from "node:assert"; import { basename } from "node:path"; import { Buffer } from "node:buffer";\nconst words = ["b"]; words.push("a"); const order = JSON.parse("[1]");`,
    `assert.ok(turn.reply.length > 0, "empty"); try { JSON.parse(turn.reply); } catch { t.check(basename("a/b"), equals("b")); } t.check(Buffer.from(words.join(), "utf8").toString("base64"), equals(order));`,
  ],
  "a class and an enum": [
    `enum Level { Low = 1, High } class Money { readonly cents: number; constructor(cents: number) { this.cents = cents; } plus(o: Money) { return new Money(this.cents + o.cents); } }`,
    `t.check(new Money(1).plus(new Money(Level.High)).cents, equals(3));`,
  ],
};

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test.for(Object.entries(CLOSED))("ordinary source stays replayable: %s", async ([, [top, body]]) => {
  expect(await issues({ "a.eval.ts": evalWith(body, top) })).toEqual([]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("an imported project module follows the same rules, and the issue names its line", async () => {
  const entry = evalWith(`t.check(stamp(), equals(1));`, `import { stamp } from "./clock.ts";`);
  expect(await issues({ "a.eval.ts": entry, "clock.ts": `export const A = 1;\nexport const stamp = () => Date.now();\n` })).toEqual([
    {
      code: "source-not-closed",
      summary: "reads the current time (Date)",
      source: { path: "clock.ts", line: 2 },
    },
  ]);
  expect(await issues({ "a.eval.ts": entry, "clock.ts": `export const stamp = () => 1;` })).toEqual([]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a module may not change what another module exports, because other Evals load it too", async () => {
  const files = { "words.ts": `export const words = ["a"];` };
  const entry = evalWith(`t.check(words.length, equals(1));`, `import { words } from "./words.ts";\nwords.push("b");`);
  expect(await issues({ ...files, "a.eval.ts": entry })).toMatchObject([{ source: { path: "a.eval.ts", line: 4 } }]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a module that the Agent also loads may hold only functions and constants", async () => {
  const entry = evalWith(`t.check(shared, equals(1));`, `import { shared } from "./shared.ts";`);
  const codes = async (source: string) =>
    (await issues({ "a.eval.ts": entry, "shared.ts": source }, ["shared.ts"])).map((issue) => issue.code);
  expect(await codes(`export const shared = "a"; export function f() { return shared; }`)).toEqual([]);
  for (const source of [
    `export const shared = { n: 0 };`,
    `export let shared = 0;`,
    `export const shared = [1];`,
    `export const shared = /a/g;`,
    `export class shared {}`,
  ])
    expect(await codes(source)).toContain("state-shared-with-agent");
});

// Names that a closed source may not use. A runtime that adds a name fails this test until someone decides about it;
// until then the check itself rejects the name.
const REJECTED_GLOBALS = String.raw`
  AbortController AbortSignal AsyncDisposableStack Atomics Blob BroadcastChannel Buffer
  ByteLengthQueuingStrategy CloseEvent CompressionStream CountQueuingStrategy Crypto CryptoKey CustomEvent
  DOMException Date DecompressionStream DisposableStack ErrorEvent Event EventTarget File FinalizationRegistry
  Float16Array FormData Function Headers Intl MessageChannel MessageEvent MessagePort Navigator Performance
  PerformanceEntry PerformanceMark PerformanceMeasure PerformanceObserver PerformanceObserverEntryList
  PerformanceResourceTiming Proxy QuotaExceededError ReadableByteStreamController ReadableStream
  ReadableStreamBYOBReader ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader
  Reflect Request Response SharedArrayBuffer Storage SubtleCrypto SuppressedError Temporal TextDecoder
  TextDecoderStream TextEncoder TextEncoderStream TransformStream TransformStreamDefaultController URL
  URLPattern URLSearchParams WeakRef WebAssembly WebSocket WritableStream WritableStreamDefaultController
  WritableStreamDefaultWriter atob btoa clearImmediate clearInterval clearTimeout console crypto escape eval
  fetch global globalThis localStorage navigator performance process queueMicrotask sessionStorage setImmediate
  setInterval setTimeout structuredClone unescape
`;
const REJECTED_MEMBERS = `
  $& $' $+ $1 $2 $3 $4 $5 $6 $7 $8 $9 $_ $\` UTC __defineGetter__ __defineSetter__ __lookupGetter__
  __lookupSetter__ __proto__ allocUnsafe allocUnsafeSlow any asciiSlice asciiWrite asyncDispose base64Slice
  base64Write base64urlSlice base64urlWrite blink bold buffer byteOffset caller captureStackTrace compile
  constructor copy copyBytesFrom create createObjectURL defineProperties defineProperty deref detached dispose
  encodeInto fontcolor fontsize for fromAsync getDate getDay getFullYear getHours getMilliseconds getMinutes
  getMonth getOwnPropertyDescriptor getOwnPropertyDescriptors getOwnPropertyNames getOwnPropertySymbols
  getPrototypeOf getSeconds getTime getTimezoneOffset getUTCDate getUTCDay getUTCFullYear getUTCHours
  getUTCMilliseconds getUTCMinutes getUTCMonth getUTCSeconds getYear hexSlice hexWrite ignoreBOM inspect
  isConcatSpreadable isEncoding isRawJSON italics keyFor lastMatch lastParen latin1Slice latin1Write leftContext
  localeCompare maxByteLength now offset parent poolSize prepareStackTrace preventExtensions prototype race
  random rawJSON readBigInt64BE readBigInt64LE readBigUInt64BE readBigUInt64LE readBigUint64BE readBigUint64LE
  readDoubleBE readDoubleLE readFloatBE readFloatLE readInt16BE readInt16LE readInt32BE readInt32LE readInt8
  readIntBE readIntLE readUInt16BE readUInt16LE readUInt32BE readUInt32LE readUInt8 readUIntBE readUIntLE
  readUint16BE readUint16LE readUint32BE readUint32LE readUint8 readUintBE readUintLE register resizable resize
  revokeObjectURL rightContext setDate setFromBase64 setFromHex setFullYear setHours setMilliseconds setMinutes
  setMonth setPrototypeOf setSeconds setTime setUTCDate setUTCFullYear setUTCHours setUTCMilliseconds
  setUTCMinutes setUTCMonth setUTCSeconds setYear species stack stackTraceLimit stringLength subarray
  toDateString toGMTString toISOString toJSON toLocaleDateString toLocaleLowerCase toLocaleString
  toLocaleTimeString toLocaleUpperCase toTemporalInstant toTimeString toUTCString transfer transferToFixedLength
  ucs2Slice ucs2Write unregister unscopables utf8Slice utf8Write writeBigInt64BE writeBigInt64LE
  writeBigUInt64BE writeBigUInt64LE writeBigUint64BE writeBigUint64LE writeDoubleBE writeDoubleLE writeFloatBE
  writeFloatLE writeInt16BE writeInt16LE writeInt32BE writeInt32LE writeInt8 writeIntBE writeIntLE writeUInt16BE
  writeUInt16LE writeUInt32BE writeUInt32LE writeUInt8 writeUIntBE writeUIntLE writeUint16BE writeUint16LE
  writeUint32BE writeUint32LE writeUint8 writeUintBE writeUintLE
`;
const list = (names: string) => names.trim().split(/\s+/u);

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("every global and built-in member of this runtime has been decided on", async () => {
  // A script file, because `node -p` and the test runner add globals of their own.
  const script = join(root, "globals.mjs");
  await writeFile(script, "console.log(JSON.stringify(Object.getOwnPropertyNames(globalThis)))");
  const globals: string[] = JSON.parse(execFileSync(process.execPath, [script], { encoding: "utf8" }));
  const rejectedGlobals = list(REJECTED_GLOBALS);
  const rejectedMembers = list(REJECTED_MEMBERS);
  expect(globals.filter((name) => !PURE_GLOBALS.has(name) && !rejectedGlobals.includes(name))).toEqual([]);
  expect(
    [...RUNTIME_MEMBERS].filter(
      (name) => !PURE_MEMBERS.has(name) && !MUTATING_MEMBERS.has(name) && !rejectedMembers.includes(name),
    ),
  ).toEqual([]);
  expect(rejectedMembers.filter((name) => PURE_MEMBERS.has(name) || MUTATING_MEMBERS.has(name))).toEqual([]);

  const uses = [
    ...rejectedGlobals.map((name) => `void ${name};`),
    ...rejectedMembers.map((name) => `void data[${JSON.stringify(name)}];`),
  ];
  const found = await issues({ "a.eval.ts": evalWith(uses.join("\n")) });
  const lines = new Set(found.map((issue) => issue.source.line));
  expect(uses.filter((_, index) => !lines.has(index + 7))).toEqual([]);
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
test("a tsconfig path alias cannot put a project file behind a name that the check trusts", async () => {
  const fake = `export const basename = () => "fake"; export const equals = () => "fake"; export const extra = 1;`;
  const files = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        paths: { "node:path": ["./fake.ts"], "niceeval/*": ["./fake.ts"], niceeval: ["./fake.ts"], "@/*": ["./*"] },
      },
    }),
    "fake.ts": fake,
    "clock.ts": `export const now = () => Date.now();`,
    "a.eval.ts": `import { basename } from "node:path"; import { equals } from "niceeval/expect"; import { now } from "@/clock.ts";
export default [basename("a/b"), typeof equals(1), typeof now()];`,
    "b.eval.ts": `import { extra } from "niceeval/extra"; export default extra;`,
  };
  expect((await issues(files)).map((issue) => issue.source.path)).toContain("clock.ts");
  const cwd = join(root, String(next - 1));
  // The loader gives the real modules for the trusted names, and follows the alias only for the other one.
  expect((await Effect.runPromise(freshImportModule(join(cwd, "a.eval.ts")))).default).toEqual(["b", "object", "number"]);
  const unlisted = sourceClosureIssues(new ProjectModuleGraph(cwd).capture(join(cwd, "b.eval.ts")), new Set());
  expect(unlisted).toMatchObject([{ summary: "imports niceeval/extra" }]);
});

describe("the modules that the Agent loads", () => {
  const experiment = (imports = "", extra = "") => `import { defineExperiment } from "niceeval";
import { agent } from "../agents/a.ts";
${imports}
${extra}
export default defineExperiment({ adapter: agent, runs: 1 });`;
  const agent = (top = "", body = "") => `import { completeEvidenceCoverage, defineAgent } from "niceeval/adapter";
${top}
export const agent = defineAgent({
  name: "a", evidenceCoverage: completeEvidenceCoverage,
  send: async () => { ${body} return { status: "completed", events: [] }; },
});`;
  const base = {
    "package.json": `{"type":"module"}`,
    "niceeval.config.ts": `import { defineConfig } from "niceeval";\nimport "./from-config.ts";\nexport default defineConfig({});`,
    "from-config.ts": `export const a = 1;`,
    "by-agent.ts": `export const a = 1;`,
    "later.ts": `export const a = 1;`,
    "experiments/e.ts": experiment(),
    "agents/a.ts": agent(`import "../by-agent.ts";`, `await import("../later.ts");`),
  };
  async function modules(files: Files, removed?: string) {
    const cwd = join(root, String(next++));
    for (const [name, content] of Object.entries({ ...base, ...files })) {
      if (name === removed) continue;
      await mkdir(dirname(join(cwd, name)), { recursive: true });
      await writeFile(join(cwd, name), content);
    }
    const [found] = await Effect.runPromise(discoverExperiments(cwd, { freshImport: true, generation: undefined }));
    const paths = agentModulePaths(found!);
    return paths === undefined ? undefined : [...paths].map((path) => path.slice(cwd.length + 1)).sort();
  }

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("include the Experiment, its Agent, the config, and what each of them imports", async () => {
    expect(await modules({})).toEqual([
      "agents/a.ts",
      "by-agent.ts",
      "experiments/e.ts",
      "from-config.ts",
      "later.ts",
      "niceeval.config.ts",
    ]);
  });

  // @feature docs/feature/replayable-grading/README.md#regrade-equivalence
  test("are unknown when source alone does not name them, and then the Eval cannot be replayed", async () => {
    const hidden = [`await import(["../later", "ts"].join("."));`, `const r = require; r("../by-agent.ts");`];
    for (const body of hidden) expect(await modules({ "agents/a.ts": agent("", body) })).toBeUndefined();
    const createRequire = agent(`import { createRequire } from "node:module"; const load = createRequire(import.meta.url);`);
    expect(await modules({ "agents/a.ts": createRequire })).toBeUndefined();
    expect(await modules({}, "niceeval.config.ts")).toBeUndefined();

    const cwd = join(root, String(next++));
    await mkdir(cwd);
    await writeFile(join(cwd, "a.eval.ts"), evalWith(""));
    const closed = new ProjectModuleGraph(cwd).capture(join(cwd, "a.eval.ts"));
    expect(sourceClosureIssues(closed, new Set())).toEqual([]);
    expect(sourceClosureIssues(closed, undefined)).toMatchObject([
      { code: "state-shared-with-agent", source: { path: "a.eval.ts", line: 1 } },
    ]);
  });
});

// @feature docs/feature/replayable-grading/README.md#regrade-equivalence
describe("state shared with another Eval of the process", () => {
  const files = (other: string, limits = `export const limits = { max: 5 };`) => ({
    "limits.ts": limits,
    "a.eval.ts": evalWith(`t.check(limits.max, equals(5));`, `import { limits } from "./limits.ts";`),
    ...{ "b.eval.ts": other },
  });
  const reads = `import { limits } from "./limits.ts";`;

  test.each([
    ["changes it", evalWith(`limits.max = 1;`, reads)],
    ["changes it through a helper", evalWith(`Object.assign(limits, { max: 1 });`, reads)],
    ["hands it to code that is not checked", evalWith(`change(limits);`, `${reads}\nimport { change } from "node:fs";`)],
  ])("rejects an Eval when another one %s", async (_name, other) => {
    expect(await issues(files(other))).toContainEqual({
      code: "source-not-closed",
      summary: "holds state that b.eval.ts may change",
      source: { path: "limits.ts", line: 1 },
    });
  });

  test("rejects an Eval when an Eval Group changes it", async () => {
    const { "b.eval.ts": _, ...own } = files("");
    const group = `${reads}\nimport a from "./a.eval.ts";\nlimits.max = 1;\nexport default { evals: [a] };`;
    expect(await issues({ ...own, "eval-group.ts": group })).toContainEqual(
      expect.objectContaining({ summary: "holds state that eval-group.ts may change" }),
    );
  });

  test.each([
    ["only reads it", files(evalWith(`t.check(limits.max, equals(4));`, reads))],
    ["is not closed but does not load it", files(evalWith(`t.check(Date.now(), equals(1));`))],
    ["is not closed and shares only functions", files(evalWith(`t.check(Date.now() > max(), equals(true));`, `import { max } from "./limits.ts";`), `export const max = () => 5; export const limits = "none";`)],
  ])("accepts an Eval when another one %s", async (_name, sources) => {
    expect(await issues(sources)).toEqual([]);
  });
});
