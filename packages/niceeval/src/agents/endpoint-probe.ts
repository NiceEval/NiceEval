import * as Effect from "effect/Effect";
import type { ProgressUpdate } from "../shared/types.ts";
import type { Sandbox } from "../types.ts";

export interface ProbeAgentHttpEndpointOptions {
  readonly sandbox: Pick<Sandbox, "runCommand">;
  readonly label: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly sensitiveValues?: readonly string[] | undefined;
  readonly progress: (update: ProgressUpdate) => void;
}

function isMissingCurlError(cause: unknown): boolean {
  if (typeof cause === "object" && cause !== null && Reflect.get(cause, "code") === "ENOENT") return true;
  const message = cause instanceof Error ? cause.message : String(cause);
  return /\bENOENT\b|curl: not found|spawn curl/iu.test(message);
}

/**
 * Runs a lightweight HTTP reachability check from inside the Sandbox before invoking a CLI agent.
 * Fails fast on missing curl, network failures, HTTP 403 (gateway/access block), and HTTP 5xx while
 * allowing 2xx/3xx/401/404 responses that confirm the endpoint itself is reachable.
 */
export function probeAgentHttpEndpoint(options: ProbeAgentHttpEndpointOptions): Effect.Effect<void, unknown> {
  const headerFlags: string[] = [];
  if (options.headers !== undefined) {
    for (const [name, value] of Object.entries(options.headers)) {
      headerFlags.push("-H", `${name}: ${value}`);
    }
  }
  return Effect.tryPromise({
    try: async (signal) => {
      options.progress({ message: `checking ${options.label}` });
      let probe: Awaited<ReturnType<Pick<Sandbox, "runCommand">["runCommand"]>>;
      try {
        probe = await options.sandbox.runCommand(
          "curl",
          [
            "--proto",
            "=http,=https",
            "--connect-timeout",
            "5",
            "--max-time",
            "15",
            "--silent",
            "--show-error",
            ...headerFlags,
            "--output",
            "/dev/null",
            "--write-out",
            "%{http_code}",
            options.url,
          ],
          options.sensitiveValues === undefined
            ? { signal, allowNonZero: true }
            : { signal, sensitiveValues: options.sensitiveValues, allowNonZero: true },
        );
      } catch (cause) {
        if (isMissingCurlError(cause)) {
          throw new Error(
            `${options.label} check failed: \`curl\` is not installed inside the Sandbox (install curl or disable checkEndpoint).`,
          );
        }
        throw cause;
      }
      if (probe.exitCode === 127) {
        throw new Error(
          `${options.label} check failed: \`curl\` is not installed inside the Sandbox (install curl or disable checkEndpoint).`,
        );
      }
      const status = Number(probe.stdout.trim());
      if (probe.exitCode !== 0 || !Number.isFinite(status) || status < 200 || status >= 500 || status === 403) {
        throw new Error(
          `${options.label} is unreachable (${options.url}): curl exit=${probe.exitCode} http=${probe.stdout.trim() || "none"}`,
        );
      }
    },
    catch: (cause) => cause,
  });
}
