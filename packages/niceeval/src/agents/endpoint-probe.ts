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

/**
 * Runs a lightweight HTTP reachability check from inside the Sandbox before invoking a CLI agent.
 * Fails fast on curl/network failures, HTTP 403 (gateway/access block), and HTTP 5xx while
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
      const probe = await options.sandbox.runCommand(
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
        options.sensitiveValues === undefined ? { signal } : { signal, sensitiveValues: options.sensitiveValues },
      );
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
