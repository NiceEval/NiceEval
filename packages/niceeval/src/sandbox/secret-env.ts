import { posix } from "node:path";
import { Predicate } from "effect";
import { resolveEnvCredential } from "../credentials/index.ts";
import { CF_ACCESS_CLIENT_ID_HEADER, CF_ACCESS_CLIENT_SECRET_HEADER } from "../shared/cloudflare-access.ts";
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
      /** Static value (non-secret by default unless `sensitive: true`). */
      readonly value: string;
      readonly sensitive?: boolean | undefined;
    };

/** Options for {@link secretEnvFile}. */
export interface SecretEnvFileOptions {
  readonly id: string;
  /** Target `.env` path inside the Sandbox (e.g. `"/opt/fixture-secrets/target-app.env"`). */
  readonly path: string;
  /** Map of target variable names inside the Sandbox `.env` file to host env or static sources. */
  readonly vars: Readonly<Record<string, SecretEnvVarSource>>;
  /**
   * Optional target variable name that receives a JSON object of Cloudflare Access headers
   * (`{ "CF-Access-Client-Id": "...", "CF-Access-Client-Secret": "..." }`, or `{}` when unset),
   * resolved via `context.credentials.cloudflareAccess()` with paired validation and automatic redaction.
   */
  readonly cloudflareAccessJsonVar?: string | undefined;
  /** Optional POSIX file mode applied after writing; defaults to `"0600"`. */
  readonly mode?: string | undefined;
  /** Additional non-secret identity inputs (for example, a resolved model name). */
  readonly identityInputs?: Readonly<Record<string, SandboxCommandIdentityValue>> | undefined;
  readonly changeFrequency?: number | undefined;
}

/** Options for {@link probeOpenAIEndpoint}. */
export interface ProbeOpenAIEndpointOptions {
  readonly id: string;
  /** Path to a `.env` file inside the Sandbox (for example, written by `secretEnvFile`). */
  readonly envFile: string;
  /** Variable name inside `envFile` for the OpenAI-compatible base URL. Defaults to `"OPENAI_BASE_URL"`. */
  readonly baseUrlVar?: string | undefined;
  /** Variable name inside `envFile` for the bearer API key. Defaults to `"OPENAI_API_KEY"`. */
  readonly apiKeyVar?: string | undefined;
  /** Variable name inside `envFile` for the model ID. Defaults to `"TARGET_APP_MODEL"`. */
  readonly modelVar?: string | undefined;
  /** Optional variable name inside `envFile` for JSON-encoded extra HTTP headers. Defaults to `"OPENAI_EXTRA_HEADERS"`. */
  readonly extraHeadersJsonVar?: string | undefined;
  /** Request timeout in milliseconds. Defaults to `20_000`. */
  readonly timeoutMs?: number | undefined;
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
  const cfVar =
    options.cloudflareAccessJsonVar === undefined
      ? undefined
      : assertEnvVarName(options.cloudflareAccessJsonVar, "secretEnvFile.cloudflareAccessJsonVar");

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
        const names = typeof source.fromEnv === "string" ? [source.fromEnv] : [...source.fromEnv];
        if (names.length === 0) {
          throw new TypeError(`secretEnvFile.vars.${checkedVar}.fromEnv must not be empty.`);
        }
        for (const name of names) assertEnvVarName(name, `secretEnvFile.vars.${checkedVar}.fromEnv`);
        return [checkedVar, { ...source, fromEnv: names }] as const;
      }
      if ("value" in source && typeof source.value === "string") {
        return [checkedVar, source] as const;
      }
      throw new TypeError(`secretEnvFile.vars.${checkedVar} must specify fromEnv or value.`);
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
        if (source.sensitive === true) context.credentials.register(source.value);
        lines.push(`${targetVar}=${shellQuote(source.value)}`);
      }

      if (cfVar !== undefined) {
        const cf = context.credentials.cloudflareAccess();
        const headers =
          cf === undefined
            ? {}
            : {
                [CF_ACCESS_CLIENT_ID_HEADER]: cf.clientId,
                [CF_ACCESS_CLIENT_SECRET_HEADER]: cf.clientSecret,
              };
        lines.push(`${cfVar}=${shellQuote(JSON.stringify(headers))}`);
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

/**
 * Runtime-only Sandbox command that sends a minimal `POST /chat/completions` (`max_tokens: 1`)
 * from inside the Sandbox using credentials sourced strictly from `envFile` (never passing
 * secret values on the command line or printing them to stdout/stderr).
 */
export function probeOpenAIEndpoint(options: ProbeOpenAIEndpointOptions): StableSandboxCommand {
  if (!Predicate.isObject(options) || Array.isArray(options)) {
    throw new TypeError("probeOpenAIEndpoint options must be an object.");
  }
  const id = assertNonEmptyText(options.id, "probeOpenAIEndpoint.id");
  const envFile = assertNonEmptyText(options.envFile, "probeOpenAIEndpoint.envFile");
  const baseUrlVar = assertEnvVarName(options.baseUrlVar ?? "OPENAI_BASE_URL", "probeOpenAIEndpoint.baseUrlVar");
  const apiKeyVar = assertEnvVarName(options.apiKeyVar ?? "OPENAI_API_KEY", "probeOpenAIEndpoint.apiKeyVar");
  const modelVar = assertEnvVarName(options.modelVar ?? "TARGET_APP_MODEL", "probeOpenAIEndpoint.modelVar");
  const extraHeadersJsonVar =
    options.extraHeadersJsonVar === undefined
      ? "OPENAI_EXTRA_HEADERS"
      : assertEnvVarName(options.extraHeadersJsonVar, "probeOpenAIEndpoint.extraHeadersJsonVar");
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("probeOpenAIEndpoint.timeoutMs must be a positive safe integer.");
  }

  return defineSandboxCommand(
    {
      id,
      revision: "1",
      inputs: { envFile, baseUrlVar, modelVar },
      changeFrequency: options.changeFrequency ?? changeFrequency.frequent,
    },
    async (sandbox, context) => {
      context.signal.throwIfAborted();
      context.progress({ message: `probing OpenAI-compatible endpoint from ${envFile}` });
      const nodeScript = `const base = (process.env[${JSON.stringify(baseUrlVar)}] || "").replace(/\\/+$/, "");
if (!base) {
  console.log(JSON.stringify({ ok: false, error: "missing " + ${JSON.stringify(baseUrlVar)} }));
  process.exit(1);
}
const model = process.env[${JSON.stringify(modelVar)}] || "";
const extra = JSON.parse(process.env[${JSON.stringify(extraHeadersJsonVar)}] || "{}");
const headers = {
  Authorization: \`Bearer \${process.env[${JSON.stringify(apiKeyVar)}] || ""}\`,
  "Content-Type": "application/json",
  ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [String(k), String(v)])),
};
const resp = await fetch(\`\${base}/chat/completions\`, {
  method: "POST",
  headers,
  body: JSON.stringify({ model, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
  signal: AbortSignal.timeout(${timeoutMs}),
});
if (!resp.ok) {
  console.log(JSON.stringify({ ok: false, status: resp.status, reason: resp.statusText, model }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, status: resp.status, model }));
`;
      const exported = [baseUrlVar, apiKeyVar, modelVar, extraHeadersJsonVar].join(" ");
      const shellCmd = `. ${shellQuote(envFile)} && export ${exported} && node --input-type=module -e ${shellQuote(nodeScript)}`;
      const result = await sandbox.runShell(shellCmd, { signal: context.signal });
      if (result.exitCode !== 0) {
        throw new Error(`OpenAI endpoint probe failed: ${(result.stdout || result.stderr).trim()}`);
      }
    },
  );
}
