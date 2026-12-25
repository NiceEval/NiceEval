// What closed Eval source may name. Anything a runtime offers and this file does not list is rejected.

const words = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/u));

/** ECMAScript globals whose results depend only on their arguments, apart from the member names left out below. */
export const PURE_GLOBALS = words(`
  undefined NaN Infinity Object Array String Number Boolean Symbol BigInt Math JSON Map Set WeakMap WeakSet RegExp
  Error EvalError RangeError ReferenceError SyntaxError TypeError URIError AggregateError Promise Iterator
  ArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array
  Float32Array Float64Array BigInt64Array BigUint64Array
  parseInt parseFloat isNaN isFinite encodeURI encodeURIComponent decodeURI decodeURIComponent
`);

/** Built-in members that change their receiver or advance an iterator. */
export const MUTATING_MEMBERS = words(`
  add append assign clear copyWithin delete fill getOrInsert getOrInsertComputed next pop push return reverse set setBigInt64
  setBigUint64 setFloat16 setFloat32 setFloat64 setInt16 setInt32 setInt8 setUint16 setUint32 setUint8 shift sort splice
  swap16 swap32 swap64 throw unshift write lastIndex
`);

/** Built-in members that read only their receiver and arguments. */
export const PURE_MEMBERS = words(`
  BYTES_PER_ELEMENT E EPSILON LN10 LN2 LOG10E LOG2E MAX_SAFE_INTEGER MAX_VALUE MIN_SAFE_INTEGER MIN_VALUE
  NEGATIVE_INFINITY NaN PI POSITIVE_INFINITY SQRT1_2 SQRT2
  abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh exp expm1 f16round floor fround hypot imul log
  log10 log1p log2 max min pow round sign sin sinh sqrt tan tanh trunc
  all allSettled catch finally reject resolve then try withResolvers
  alloc byteLength canParse compare concat equals from isBuffer
  apply arguments bind call length name
  asIntN asUintN at charAt charCodeAt codePointAt endsWith includes indexOf isWellFormed lastIndexOf match matchAll
  normalize padEnd padStart raw repeat replace replaceAll search slice split startsWith substr substring toLowerCase
  toUpperCase toWellFormed trim trimEnd trimLeft trimRight trimStart
  fromCharCode fromCodePoint isFinite isInteger isNaN isSafeInteger parseFloat parseInt toExponential toFixed toPrecision
  toString valueOf
  entries freeze fromEntries groupBy has hasOwn hasOwnProperty is isExtensible isFrozen isPrototypeOf isSealed
  keys propertyIsEnumerable seal values
  drop every filter find findIndex findLast findLastIndex flat flatMap forEach isArray join map of reduce reduceRight some
  take toArray toReversed toSorted toSpliced with
  difference get getAll intersection isDisjointFrom isSubsetOf isSupersetOf size symmetricDifference union
  dotAll escape exec flags global hasIndices ignoreCase multiline source sticky test unicode unicodeSets
  asyncIterator description hasInstance iterator toPrimitive toStringTag
  cause errors isError message
  parse stringify
  decode encode encoding fatal
  getBigInt64 getBigUint64 getFloat16 getFloat32 getFloat64 getInt16 getInt32 getInt8 getUint16 getUint32 getUint8 isView
  fromBase64 fromHex toBase64 toHex
  hash host hostname href origin password pathname port protocol searchParams username
  input anchor big fixed link small strike sub sup
`);

/** Names of every member reachable from a built-in value in this runtime, whether or not it is pure. */
export const RUNTIME_MEMBERS: ReadonlySet<string> = (() => {
  const names = new Set<string>();
  const add = (value: unknown): void => {
    if ((typeof value !== "object" || value === null) && typeof value !== "function") return;
    for (const name of Object.getOwnPropertyNames(value)) names.add(name);
  };
  const prototypeOf = (value: object): object => Object.getPrototypeOf(value) as object;
  for (const name of [
    ...PURE_GLOBALS,
    "Function",
    "Date",
    "WeakRef",
    "FinalizationRegistry",
    "Buffer",
    "URL",
    "URLSearchParams",
    "TextEncoder",
    "TextDecoder",
  ]) {
    const value = (globalThis as Record<string, unknown>)[name];
    add(value);
    if (typeof value === "function") add(value.prototype);
  }
  const generator = function* () {};
  const asyncGenerator = async function* () {};
  for (const value of [
    new Error("sample"),
    function sample() {},
    prototypeOf(Uint8Array),
    (prototypeOf(Uint8Array) as { prototype: object }).prototype,
    prototypeOf(generator),
    prototypeOf(asyncGenerator),
    prototypeOf(prototypeOf(generator())),
    prototypeOf(prototypeOf(asyncGenerator())),
    prototypeOf(async () => {}),
    prototypeOf([][Symbol.iterator]()),
    prototypeOf(new Map().entries()),
    prototypeOf("sample".matchAll(/a/gu)),
  ])
    add(value);
  return names;
})();

/** Imports that closed source may use, by module and exported name. A new export is rejected until it is listed. */
export const PURE_IMPORTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["niceeval", words("defineEval defineScoreEval defineUser EvalFatalError ExperimentFatalError")],
  [
    "niceeval/expect",
    words(`
      defineGrade defineJudge defineJudgeAgent factuality faithfulness instructionFollowing pairwisePreference
      and atLeast atMost between commandMatch commandSucceeded countWhere defineScoreMatch equals eventMatch every
      filterWhere greaterThan hasLength includes inOrder isDefined jsonMatch jsonMentionsAnyPath lessThan matches mapEach
      mapValue nonEmpty not or pattern satisfies some toolMatch defineMaterialMatch defineContextMatch measured quantile
      ms seconds tokens usd ratio count bytes
    `),
  ],
  ["niceeval/loaders", words("loadCriteria loadJson loadPrivate loadText loadYaml")],
  ["niceeval/judge", words("OpenAIProvider OpenRouterProvider TypesafeProvider VercelProvider judgeImage")],
  [
    "niceeval/sandbox",
    words(`
      SandboxCommandExitError actionRef changeFrequency checkout command gitCheckout installTool registerSandboxContent
      sandboxContent sandboxLayer shell shellQuote uploadDirectory uploadFile writeBytes writeText
    `),
  ],
  // The default export of assert is callable; its messages depend on the terminal, see the caught-assertion rule.
  [
    "node:assert",
    words(`
      default deepEqual deepStrictEqual doesNotMatch doesNotReject doesNotThrow equal fail ifError match notDeepEqual
      notDeepStrictEqual notEqual notStrictEqual ok partialDeepStrictEqual rejects strictEqual throws
    `),
  ],
  // resolve() and relative() read the working directory.
  ["node:path", words("basename dirname extname isAbsolute join normalize")],
  // A hash object holds state, so the check also rejects one that a module keeps.
  ["node:crypto", words("createHash")],
  ["node:url", words("fileURLToPath")],
  ["node:util", words("isDeepStrictEqual stripVTControlCharacters toUSVString")],
  ["node:buffer", words("Buffer")],
]);

/** Loaders run their callback during module evaluation; the other NiceEval functions keep it for later. */
export const IMMEDIATE_IMPORTS = words("loadCriteria loadJson loadPrivate loadText loadYaml");

/** Calls that return a new array, object or string which no other code holds. */
export const FRESH_RESULT_MEMBERS = words(`
  concat entries filter flat flatMap from fromEntries groupBy join keys map of parse split toReversed toSorted
  toSpliced values with
`);

/** Members whose first argument is called at once. */
export const CALLBACK_MEMBERS = words(`
  every filter find findIndex findLast findLastIndex flatMap forEach from groupBy map parse reduce reduceRight
  replace replaceAll some sort stringify then toSorted try
`);

/** Array and Iterator callbacks that receive a numeric index second. `forEach` is absent: Map passes its key there. */
export const INDEXED_CALLBACK_MEMBERS = words("every filter find findIndex findLast findLastIndex flatMap map some");

// Code that test(t) cannot reach computes fields which an identity compares by value. It may also read these.

export const LOAD_GLOBALS = words(`
  Buffer Date Intl TextDecoder TextEncoder URL URLSearchParams atob btoa structuredClone
`);
/** Host objects of which only the listed members may be named. */
export const LOAD_OBJECTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["process", words("arch argv cwd env platform version versions")],
  ["performance", words("now timeOrigin")],
]);
export const LOAD_MEMBERS = words(`
  UTC now getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime getTimezoneOffset
  getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMilliseconds getUTCMinutes getUTCMonth getUTCSeconds
  toDateString toISOString toJSON toTimeString toUTCString
  localeCompare toLocaleDateString toLocaleLowerCase toLocaleString toLocaleTimeString toLocaleUpperCase
`);
export const LOAD_IMPORTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // Every option of these enters the execution identity by value, except the names in NAMED_ONLY (reachability.ts).
  ["niceeval/sandbox", words("INSTABOX_MACHINE_SPECS dockerComposeSandbox dockerSandbox e2bSandbox instaboxSandbox")],
  ["node:fs", words("existsSync lstatSync readFileSync readdirSync realpathSync statSync")],
  ["node:os", words("EOL arch availableParallelism cpus homedir hostname platform release tmpdir type")],
  ["node:path", words("delimiter format join parse relative resolve sep")],
  ["node:url", words("URL URLSearchParams pathToFileURL")],
]);
