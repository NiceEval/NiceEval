import { posix } from "node:path";
import { Predicate } from "effect";
import { resolveEnvCredential, resolveEnvMap } from "../credentials/index.ts";
import { changeFrequency } from "./action.ts";
import { defineSandboxCommand, type SandboxCommandIdentityValue, type StableSandboxCommand } from "./commands.ts";
import { shellQuote } from "./shell.ts";

const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const FILE_MODE = /^[0-7]{3,4}$/u;

/** Source specification for a variable written by {@link secretEnvFile}. */
export type SecretEnvVarSource =
  | string
  | {
      /** Host environment variable name or ordered fallback chain. */
      readonly fromEnv: string | readonly string[];
      /** Throw when none of the candidate env vars is set. Defaults to true. */
      readonly required?: boolean | undefined;
      /** Optional URL protocol check on the resolved value. */
      readonly validate?: "https-url" | "http-url" | undefined;
      /** Register the resolved value in `NiceEvalCredentials` for redaction. Defaults to true. */
      readonly sensitive?: boolean | undefined;
    }
  | {
      /**
       * Map of JSON object keys (such as HTTP header names) to host env var names or fallback chains.
       * Serialized as a JSON object string (or `"{}"` when all optional entries are unset).
       */
      readonly jsonFromEnv: Readonly<Record<string, string | readonly string[]>>;
      /** Require either every mapped variable to be set or none of them. Defaults to false. */
      readonly allOrNone?: boolean | undefined;
      /** Throw when any mapped variable is unset. Defaults to false. */
      readonly required?: boolean | undefined;
      /** Register resolved values in `NiceEvalCredentials` for redaction. Defaults to true. */
      readonly sensitive?: boolean | undefined;
    }
  | {
      /** Static value (non-secret by default unless `sensitive: true`). */
      readonly value: string;
      readonly sensitive?: boolean | undefined;
    };

/** Options for {@link secretEnvFile}. */
export interface SecretEnvFileOptions {
  readonly id: string;
  /** Target `.env` path inside the Sandbox (e.g. `"/opt/fixture-secrets/app.env"`). */
  readonly path: string;
  /** Map of target variable names inside the Sandbox `.env` file to host env or static sources. */
  readonly vars: Readonly<Record<string, SecretEnvVarSource>>;
  /** Optional POSIX file mode applied after writing; defaults to `"0600"`. */
  readonly mode?: string | undefined;
  /** Additional non-secret identity inputs (for example, a resolved model name). */
  readonly identityInputs?: Readonly<Record<string, SandboxCommandIdentityValue>> | undefined;
  readonly changeFrequency?: number | undefined;
}

function assertNonEmptyText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "" || /\p{Cc}/u.test(value)) {
    throw new TypeError(`${label} must be a non-empty, control-free string.`);
  }
  return value.trim();
}

function assertEnvVarName(value: unknown, label: string): string {
  const name = assertNonEmptyText(value, label);
  if (!ENV_VAR_NAME.test(name)) {
    throw new TypeError(`${label} must be a valid environment variable name.`);
  }
  return name;
}

function normalizeEnvCandidates(value: string | readonly string[], label: string): readonly string[] {
  const names = typeof value === "string" ? [value] : [...value];
  if (names.length === 0) {
    throw new TypeError(`${label} must not be empty.`);
  }
  return names.map((name) => assertEnvVarName(name, label));
}

function validateUrl(value: string, kind: "https-url" | "http-url", label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`${label} must be a valid URL.`);
  }
  if (kind === "https-url" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use HTTPS.`);
  }
  if (kind === "http-url" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use HTTP or HTTPS.`);
  }
}

/**
 * Runtime-only Sandbox command that writes a shell-quoted `.env` file from host environment
 * variables, automatically registering all sensitive values in `NiceEvalCredentials` so they
 * are redacted across commands, errors, and Records and never enter BeforeCache snapshots.
 */
export function secretEnvFile(options: SecretEnvFileOptions): StableSandboxCommand {
  if (!Predicate.isObject(options) || Array.isArray(options)) {
    throw new TypeError("secretEnvFile options must be an object.");
  }
  const id = assertNonEmptyText(options.id, "secretEnvFile.id");
  const targetPath = assertNonEmptyText(options.path, "secretEnvFile.path");
  if (!Predicate.isObject(options.vars) || Array.isArray(options.vars)) {
    throw new TypeError("secretEnvFile.vars must be an object.");
  }
  const mode = options.mode === undefined ? "0600" : assertNonEmptyText(options.mode, "secretEnvFile.mode");
  if (!FILE_MODE.test(mode)) {
    throw new TypeError("secretEnvFile.mode must be an octal permission string such as '0600'.");
  }

  const entries: readonly (readonly [string, SecretEnvVarSource])[] = Object.entries(options.vars).map(
    ([targetVar, source]) => {
      const checkedVar = assertEnvVarName(targetVar, `secretEnvFile.vars.${targetVar}`);
      if (typeof source === "string") {
        return [checkedVar, assertEnvVarName(source, `secretEnvFile.vars.${checkedVar}`)] as const;
      }
      if (!Predicate.isObject(source) || Array.isArray(source)) {
        throw new TypeError(`secretEnvFile.vars.${checkedVar} must be an env var name or descriptor.`);
      }
      if ("fromEnv" in source) {
        const names = normalizeEnvCandidates(source.fromEnv, `secretEnvFile.vars.${checkedVar}.fromEnv`);
        return [checkedVar, { ...source, fromEnv: names }] as const;
      }
      if ("jsonFromEnv" in source) {
        if (!Predicate.isObject(source.jsonFromEnv) || Array.isArray(source.jsonFromEnv)) {
          throw new TypeError(`secretEnvFile.vars.${checkedVar}.jsonFromEnv must be an object.`);
        }
        const normalizedMapping: Record<string, readonly string[]> = {};
        for (const [jsonKey, envRef] of Object.entries(source.jsonFromEnv)) {
          const checkedKey = assertNonEmptyText(jsonKey, `secretEnvFile.vars.${checkedVar}.jsonFromEnv key`);
          normalizedMapping[checkedKey] = normalizeEnvCandidates(
            envRef,
            `secretEnvFile.vars.${checkedVar}.jsonFromEnv.${checkedKey}`,
          );
        }
        return [checkedVar, { ...source, jsonFromEnv: normalizedMapping }] as const;
      }
      if ("value" in source && typeof source.value === "string") {
        return [checkedVar, source] as const;
      }
      throw new TypeError(`secretEnvFile.vars.${checkedVar} must specify fromEnv, jsonFromEnv, or value.`);
    },
  );

  return defineSandboxCommand(
    {
      id,
      revision: "1",
      inputs: { path: targetPath, ...(options.identityInputs ?? {}) },
      changeFrequency: options.changeFrequency ?? changeFrequency.frequent,
    },
    async (sandbox, context) => {
      context.signal.throwIfAborted();
      const lines: string[] = [];

      for (const [targetVar, source] of entries) {
        if (typeof source === "string") {
          const resolved = context.credentials.env(source, { required: true })!;
          lines.push(`${targetVar}=${shellQuote(resolved)}`);
          continue;
        }
        if ("fromEnv" in source) {
          const required = source.required !== false;
          const sensitive = source.sensitive !== false;
          const resolved = sensitive
            ? context.credentials.env(source.fromEnv, { required })
            : resolveEnvCredential(source.fromEnv, { required });
          if (resolved === undefined) continue;
          if (source.validate !== undefined) {
            const label = typeof source.fromEnv === "string" ? source.fromEnv : source.fromEnv.join(" / ");
            validateUrl(resolved, source.validate, label);
          }
          lines.push(`${targetVar}=${shellQuote(resolved)}`);
          continue;
        }
        if ("jsonFromEnv" in source) {
          const sensitive = source.sensitive !== false;
          const resolved = sensitive
            ? context.credentials.envMap(source.jsonFromEnv, {
                allOrNone: source.allOrNone,
                required: source.required,
              })
            : resolveEnvMap(source.jsonFromEnv, {
                allOrNone: source.allOrNone,
                required: source.required,
              });
          lines.push(`${targetVar}=${shellQuote(JSON.stringify(resolved))}`);
          continue;
        }
        if (source.sensitive === true) context.credentials.register(source.value);
        lines.push(`${targetVar}=${shellQuote(source.value)}`);
      }

      const dir = posix.dirname(targetPath);
      if (dir !== "." && dir !== "/") {
        if (!(await sandbox.pathExists(dir))) {
          await sandbox.runCommandOrThrow("mkdir", ["-p", dir], { signal: context.signal });
        }
      }
      context.progress({ message: `writing runtime secret env file (${targetPath})` });
      await sandbox.writeText(targetPath, `${lines.join("\n")}\n`);
      await sandbox.runCommandOrThrow("chmod", [mode, targetPath], { signal: context.signal });
      context.signal.throwIfAborted();
    },
  );
}
