import { Context, Predicate } from "effect";
import { knownSensitiveValues, rememberSensitiveValues } from "../sandbox/redaction.ts";

/** Options for {@link resolveEnvCredential}. */
export interface ResolveEnvCredentialOptions {
  /** Throw a descriptive error when none of the candidate variables is set. Defaults to false. */
  readonly required?: boolean | undefined;
  /** Optional custom environment map; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** Options for {@link resolveEnvMap}. */
export interface ResolveEnvMapOptions {
  /** Require either every entry in the map to be set or none of them. Defaults to false. */
  readonly allOrNone?: boolean | undefined;
  /** Throw a descriptive error when any entry is unset. Defaults to false. */
  readonly required?: boolean | undefined;
  /** Optional custom environment map; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

function formatCandidates(names: string | readonly string[]): string {
  const candidates = typeof names === "string" ? [names] : names;
  return candidates.length === 1 ? candidates[0]! : candidates.join(" or ");
}

/**
 * Resolves the first non-empty value from one environment variable name or a fallback chain of names.
 */
export function resolveEnvCredential(
  names: string | readonly string[],
  options: ResolveEnvCredentialOptions = {},
): string | undefined {
  const candidates = typeof names === "string" ? [names] : names;
  if (candidates.length === 0) {
    throw new TypeError("resolveEnvCredential requires at least one environment variable name.");
  }
  const source = options.env ?? process.env;
  for (const name of candidates) {
    const raw = source[name]?.trim();
    if (raw !== undefined && raw.length > 0) return raw;
  }
  if (options.required === true) {
    throw new Error(
      `Missing required credential environment variable ${formatCandidates(candidates)} (configure it in .env).`,
    );
  }
  return undefined;
}

/**
 * Resolves a map of output keys (such as HTTP header names) from host environment variable names
 * or fallback chains. Supports `allOrNone` validation for paired credentials and `required` mode.
 */
export function resolveEnvMap(
  mapping: Readonly<Record<string, string | readonly string[]>>,
  options: ResolveEnvMapOptions = {},
): Readonly<Record<string, string>> {
  if (!Predicate.isObject(mapping) || Array.isArray(mapping)) {
    throw new TypeError("resolveEnvMap mapping must be an object.");
  }
  const resolved: Record<string, string> = {};
  const presentLabels: string[] = [];
  const missingLabels: string[] = [];

  for (const [key, names] of Object.entries(mapping)) {
    const value = resolveEnvCredential(names, { env: options.env });
    if (value !== undefined) {
      resolved[key] = value;
      presentLabels.push(formatCandidates(names));
    } else {
      missingLabels.push(formatCandidates(names));
    }
  }

  if (options.required === true && missingLabels.length > 0) {
    throw new Error(
      `Missing required credential environment variable(s): ${missingLabels.join(", ")} (configure them in .env).`,
    );
  }
  if (options.allOrNone === true && presentLabels.length > 0 && missingLabels.length > 0) {
    throw new Error(
      `Incomplete credential group: ${presentLabels.join(", ")} set without ${missingLabels.join(", ")} (set all or none).`,
    );
  }
  return resolved;
}

/**
 * Unified credential capability exposed on NiceEval lifecycle contexts (`ExperimentHookContext`,
 * `AgentContext`, `SandboxCommandContext`) and backed by the Effect `NiceEvalCredentials` service.
 *
 * Every secret resolved or registered through this handle enters the active redaction scope
 * (Invocation-wide registrations inherit automatically into every Attempt in that Invocation)
 * and never enters execution fingerprints, BeforeCache declarations, or published Records.
 */
export interface NiceEvalCredentialsHandle {
  /** Register one or more secret values for redaction in this scope. */
  register(...values: readonly (string | undefined)[]): void;
  /** Resolve an env var (or fallback chain) and register its value for redaction. */
  env(names: string | readonly string[], options?: { readonly required?: boolean | undefined }): string | undefined;
  /**
   * Resolve a map of keys from host env vars (or fallback chains) and register every resolved
   * value for redaction. Supports `allOrNone` for paired tokens and `required` for mandatory sets.
   */
  envMap(
    mapping: Readonly<Record<string, string | readonly string[]>>,
    options?: { readonly allOrNone?: boolean | undefined; readonly required?: boolean | undefined },
  ): Readonly<Record<string, string>>;
}

export interface NiceEvalCredentialsService extends NiceEvalCredentialsHandle {
  /** Sensitive values registered in this scope (including inherited parent scope). */
  readonly sensitiveValues: ReadonlySet<string>;
}

/** Internal listener-enabled store so Invocation-level dynamic registrations propagate into active Attempts. */
export interface NiceEvalCredentialsStore extends NiceEvalCredentialsService {
  readonly subscribe: (listener: (values: readonly string[]) => void) => () => void;
}

/** Creates a standalone `NiceEvalCredentials` store (useful in custom runners or adapter unit tests). */
export function createNiceEvalCredentials(target: Set<string> = new Set<string>()): NiceEvalCredentialsStore {
  const listeners = new Set<(values: readonly string[]) => void>();
  const register = (...values: readonly (string | undefined)[]): void => {
    const known = knownSensitiveValues(...values);
    if (known.length === 0) return;
    rememberSensitiveValues(target, known);
    for (const listener of listeners) listener(known);
  };
  const env = (
    names: string | readonly string[],
    options?: { readonly required?: boolean | undefined },
  ): string | undefined => {
    const value = resolveEnvCredential(names, options);
    if (value !== undefined) register(value);
    return value;
  };
  const envMap = (
    mapping: Readonly<Record<string, string | readonly string[]>>,
    options?: { readonly allOrNone?: boolean | undefined; readonly required?: boolean | undefined },
  ): Readonly<Record<string, string>> => {
    const values = resolveEnvMap(mapping, options);
    const resolvedValues = Object.values(values);
    if (resolvedValues.length > 0) register(...resolvedValues);
    return values;
  };
  return {
    register,
    env,
    envMap,
    sensitiveValues: target,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Forks an Attempt-local credential store that inherits all current and future registrations
 * from an optional parent Invocation store, with an unsubscribe callback to avoid retaining closed Attempts.
 */
export function forkNiceEvalCredentials(
  target: Set<string>,
  parent?: NiceEvalCredentialsStore,
): { readonly credentials: NiceEvalCredentialsStore; readonly detach: () => void } {
  const credentials = createNiceEvalCredentials(target);
  if (parent === undefined) return { credentials, detach: () => {} };
  rememberSensitiveValues(target, parent.sensitiveValues);
  const detach = parent.subscribe((values) => rememberSensitiveValues(target, values));
  return { credentials, detach };
}

/** Effect service providing unified Invocation/Attempt credential resolution and redaction registration. */
export const NiceEvalCredentials = Context.Reference<NiceEvalCredentialsService>("niceeval/NiceEvalCredentials", {
  defaultValue: () => createNiceEvalCredentials(),
});
