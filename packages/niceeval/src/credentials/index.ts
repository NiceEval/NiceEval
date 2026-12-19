import { Context } from "effect";
import { resolveCloudflareAccessCredentials, type CloudflareAccessCredentials } from "../shared/cloudflare-access.ts";
import { knownSensitiveValues, rememberSensitiveValues } from "../sandbox/redaction.ts";

/** Options for {@link resolveEnvCredential}. */
export interface ResolveEnvCredentialOptions {
  /** Throw a descriptive error when none of the candidate variables is set. Defaults to false. */
  readonly required?: boolean | undefined;
  /** Optional custom environment map; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv | undefined;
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
    const label = candidates.length === 1 ? candidates[0]! : candidates.join(" or ");
    throw new Error(`Missing required credential environment variable ${label} (configure it in .env).`);
  }
  return undefined;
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
  /** Resolve Cloudflare Access service-token credentials with paired validation and register both values. */
  cloudflareAccess(): CloudflareAccessCredentials | undefined;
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
  const cloudflareAccess = (): CloudflareAccessCredentials | undefined => {
    const resolved = resolveCloudflareAccessCredentials(process.env);
    if (resolved.state === "incomplete") throw new Error(resolved.message);
    if (resolved.state === "absent") return undefined;
    register(resolved.credentials.clientId, resolved.credentials.clientSecret);
    return resolved.credentials;
  };
  return {
    register,
    env,
    cloudflareAccess,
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
