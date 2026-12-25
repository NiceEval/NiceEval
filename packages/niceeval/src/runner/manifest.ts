// Identity explanations are detached, credential-free planning values.
// Contract: docs/feature/experiments/architecture/cache.md, “差异说明”.
import * as Schema from "effect/Schema";
import type { JsonValue } from "../types.ts";
import type { RunContext } from "../record/model/run-context.ts";
import { IdentityJsonSchema, type IdentityManifestEntry } from "../record/family/identity-manifests/schema.ts";
import type { IdentityDelta, IdentityDiagnosticFact, IdentityExplanation } from "./identity-explanation-schema.ts";
import { behaviorOwner, configOwner, evalFieldOwner, type IdentityOwner } from "./identity-ownership.ts";
import { isReplyModelPath } from "./config-identity.ts";
import { summarizeStructuredIdentityChange } from "./identity-summary.ts";

export type { EvalManifest } from "../record/manifest.ts";
export {
  IdentityDeltaSchema,
  IdentityDiagnosticSchema,
  IdentityExplanationSchema,
  type IdentityDelta,
  type IdentityDiagnosticFact,
  type IdentityDiagnostic,
  type IdentityExplanation,
} from "./identity-explanation-schema.ts";

export const shortHash = (value: string): string => value.slice(0, 12);
const serializeValue = (value: JsonValue): string =>
  (typeof value === "string" ? value : JSON.stringify(value)).slice(0, 512);
const canonical = (value: JsonValue): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(function compareKeys([a], [b]) {
            if (a < b) return -1;
            if (a > b) return 1;
            return 0;
          }),
        )
      : item,
  );

function faceDeltas<T extends JsonValue>(
  prefix: string,
  from: Readonly<Record<string, T>>,
  to: Readonly<Record<string, T>>,
  render: (value: T) => string = serializeValue,
): IdentityDelta[] {
  return [...new Set([...Object.keys(from), ...Object.keys(to)])].sort().flatMap((key): IdentityDelta[] => {
    const hasFrom = Object.hasOwn(from, key),
      hasTo = Object.hasOwn(to, key);
    if (hasFrom && hasTo && canonical(from[key]!) === canonical(to[key]!)) return [];
    const structured = prefix === "plan" ? summarizeStructuredIdentityChange(from[key], to[key]) : undefined;
    function deltaKind(): IdentityDelta["kind"] {
      if (!hasFrom) return "added";
      if (!hasTo) return "removed";
      return "changed";
    }
    return [
      {
        selector: `${prefix}:${key}`,
        kind: deltaKind(),
        ...(hasFrom ? { from: structured?.from ?? render(from[key]!) } : {}),
        ...(hasTo ? { to: structured?.to ?? render(to[key]!) } : {}),
      },
    ];
  });
}

export function identityDeltas(
  historical: IdentityManifestEntry,
  current: IdentityManifestEntry,
): readonly IdentityDelta[] {
  const plan = faceDeltas(
    "plan",
    historical.plan === undefined ? {} : { physical: historical.plan },
    current.plan === undefined ? {} : { physical: current.plan },
  );
  return [
    ...faceDeltas("niceeval", historical.niceeval, current.niceeval),
    ...faceDeltas("config", historical.config, current.config),
    ...plan,
    ...faceDeltas("plugins", historical.plugins ?? {}, current.plugins ?? {}),
    ...faceDeltas("source", historical.source, current.source, shortHash),
    ...faceDeltas("data", historical.data, current.data, shortHash),
    ...faceDeltas("upload", historical.uploads ?? {}, current.uploads ?? {}, shortHash),
    ...faceDeltas("package", historical.packages ?? {}, current.packages ?? {}, shortHash),
  ];
}

/** Only persisted context fields whose selector exists in the current manifest are comparable. */
export function legacyIdentityDeltas(input: {
  readonly current: IdentityManifestEntry;
  readonly context: RunContext | undefined;
  readonly source: Readonly<Record<string, string>> | undefined;
}): readonly IdentityDelta[] {
  const prior: Record<string, JsonValue> = {};
  const current: Record<string, JsonValue> = {};
  const execution = input.context?.execution;
  const put = (path: string, value: JsonValue) => {
    if (!Object.hasOwn(input.current.config, path)) return;
    prior[path] = value;
    current[path] = input.current.config[path]!;
  };
  if (execution !== undefined) {
    if (execution.adapter === null) put("adapter", null);
    for (const [key, value] of Object.entries(execution.adapter ?? {})) put(`adapter.${key}`, value);
    for (const path of ["model", "reasoningEffort"] as const) {
      if (Object.hasOwn(input.current.config, path)) {
        current[path] = input.current.config[path]!;
        if (execution[path] !== null) prior[path] = execution[path];
      }
    }
    for (const path of Object.keys(input.current.config).filter((path) => path.startsWith("flags."))) {
      const key = path.slice(6);
      if (Object.hasOwn(execution.flags, key)) put(path, execution.flags[key] as JsonValue);
      else current[path] = input.current.config[path]!;
    }
    // Run context stores Plugin identities, not the pair-owned Plugin graph.
    // Compare only keys carrying an exact persisted identity at both ends.
    const pluginProjection = Schema.decodeUnknownResult(
      Schema.Struct({
        lifecycles: Schema.Array(
          Schema.Struct({ name: Schema.String, key: Schema.String, identity: IdentityJsonSchema }),
        ),
      }),
    )(input.current.config.plugins);
    if (pluginProjection._tag === "Success") {
      const from: JsonValue[] = [],
        to: JsonValue[] = [];
      for (const plugin of pluginProjection.success.lifecycles) {
        const recorded = execution.plugins?.find((entry) => entry.name === plugin.name && entry.key === plugin.key);
        if (recorded === undefined) continue;
        from.push({ name: recorded.name, key: recorded.key, identity: recorded.identity as JsonValue });
        to.push({ name: plugin.name, key: plugin.key, identity: plugin.identity });
      }
      if (from.length > 0) {
        prior.plugins = from;
        current.plugins = to;
      }
    }
  }
  const priorSource: Record<string, string> = {},
    currentSource: Record<string, string> = {};
  for (const [path, hash] of Object.entries(input.source ?? {})) {
    if (Object.hasOwn(input.current.source, path)) {
      priorSource[path] = hash;
      currentSource[path] = input.current.source[path]!;
    }
  }
  return [...faceDeltas("config", prior, current), ...faceDeltas("source", priorSource, currentSource, shortHash)];
}

export function unexplainedIdentity(
  code: string,
  summary: string,
  observedDeltas?: readonly IdentityDelta[],
  limitations?: readonly string[],
  facts?: readonly IdentityDiagnosticFact[],
): IdentityExplanation {
  return {
    kind: "unexplained",
    diagnostic: {
      code,
      summary,
      ...(observedDeltas === undefined ? {} : { observedDeltas }),
      ...(limitations === undefined ? {} : { limitations }),
      ...(facts === undefined ? {} : { facts }),
    },
  };
}

/** The identities a named difference belongs to. */
function ownersOf({ selector }: IdentityDelta, sides: readonly IdentityManifestEntry[]): readonly IdentityOwner[] {
  const split = selector.indexOf(":");
  const face = selector.slice(0, split);
  const key = selector.slice(split + 1);
  if (face === "niceeval") return [behaviorOwner(key)];
  if (face === "config") {
    const owner = configOwner(key.split(".", 1)[0]!);
    // The Judge model also writes simulated user replies.
    const writesReplies =
      isReplyModelPath(key) && sides.some(({ niceeval }) => Object.hasOwn(niceeval, "simulatedUser"));
    return writesReplies ? ["execution", "grading"] : [owner];
  }
  if (face === "eval") return [evalFieldOwner(key)];
  if (face === "upload" || face === "package") return ["execution", "grading"];
  if (face !== "source" && face !== "data") return ["execution"];
  const owners = sides.map((side) =>
    Object.hasOwn(side.executionPaths ?? {}, key) ? side.executionPaths![key]! : "grading",
  );
  return (["execution", "grading"] as const).filter((owner) => owners.includes(owner) || owners.includes("both"));
}

/** What one Run recorded about the inputs of an Eval. */
export interface RecordedIdentityInputs {
  readonly manifest: IdentityManifestEntry | undefined;
  readonly context: RunContext | undefined;
  /** Only read when the manifest is missing. */
  readonly sourceHashes: Readonly<Record<string, string>> | undefined;
}

/** Digests decide equality. Called for unequal digests of one identity, to name what differs under it. */
export function explainIdentityMismatch(
  owner: IdentityOwner,
  recorded: RecordedIdentityInputs,
  current: IdentityManifestEntry | undefined,
): IdentityExplanation {
  const from = recorded.manifest;
  if (from === undefined || current === undefined) {
    return unexplainedIdentity(
      "identity-manifest-missing",
      "The historical identity manifest is missing; only persisted context and matching source paths can be compared.",
      current === undefined
        ? undefined
        : legacyIdentityDeltas({ current, context: recorded.context, source: recorded.sourceHashes }),
      [
        "Physical plan, managed data, remaining configuration, and NiceEval identity cannot be compared without the identity manifest.",
      ],
    );
  }
  // `eval` values also sit in the source graph, so only the split comparison names them.
  const deltas = [...identityDeltas(from, current), ...faceDeltas("eval", from.eval ?? {}, current.eval ?? {})].filter(
    (delta) => ownersOf(delta, [from, current]).includes(owner),
  );
  // Without a name, the difference must not look like none.
  if (
    owner === "grading" &&
    (from.digests === undefined || from.digests.evalSource !== current.digests?.evalSource) &&
    !deltas.some(({ selector }) => /^(?:source|data|upload|package):/u.test(selector))
  )
    deltas.push({ selector: "graph:eval", kind: "unknown" });
  if (deltas.some((delta) => delta.selector.startsWith("niceeval:")))
    return unexplainedIdentity(
      "niceeval-identity-changed",
      "NiceEval identity changed. Rerun the affected experiments.",
      deltas,
    );
  const [first, ...rest] = deltas;
  return first === undefined
    ? unexplainedIdentity(
        "niceeval-identity-changed",
        "NiceEval identity calculation changed. Rerun the affected experiments.",
        deltas,
      )
    : { kind: "changed", deltas: [first, ...rest] };
}

/** A changed file and the values of `tags` or `metadata` written in it, which an operator can review. */
export function isSourceOnlyChange(explanation: IdentityExplanation | undefined): boolean {
  if (explanation?.kind !== "changed") return false;
  const sources = explanation.deltas.filter(({ selector }) => selector.startsWith("source:"));
  const values = explanation.deltas.filter(({ selector }) => selector === "eval:tags" || selector === "eval:metadata");
  return sources.length > 0 && sources.length + values.length === explanation.deltas.length;
}
