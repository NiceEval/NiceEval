import { completeEvidenceCoverage } from "../assertions/coverage.ts";
import { defineAgent, defineSandboxAgent } from "../define.ts";
import { definePlannedSandboxCommand } from "../sandbox/commands.ts";
import type { DirectAgent, SandboxAgent, Turn } from "../types.ts";

/** Options for the built-in zero-cost `noopAgent()` probe adapter. */
export interface NoopAgentOptions {
  /** Agent display name and identity label. Defaults to `"noop"`. */
  readonly name?: string | undefined;
  /** `"sandbox"` (default, for Sandbox Evals) or `"direct"` (for Direct Evals). */
  readonly kind?: "sandbox" | "direct" | undefined;
  /** Fixed assistant reply returned on every turn. Defaults to `""`. */
  readonly reply?: string | undefined;
}

const ALLOWED_KEYS = new Set(["name", "kind", "reply"]);

const NOOP_INSTALL_PROBE = definePlannedSandboxCommand(
  { id: "niceeval.noop-agent.probe", revision: "1", inputs: null },
  () => {},
  {
    label: "noop agent requires no installation",
    condition: undefined,
    truth: "known-no-command",
    reason: {
      code: "noop-agent",
      summary: "noopAgent requires no CLI installation in the Sandbox",
    },
  },
);

function normalizeNoopAgentOptions(options: unknown): {
  readonly name: string;
  readonly kind: "sandbox" | "direct";
  readonly reply: string;
} {
  if (options === undefined) {
    return { name: "noop", kind: "sandbox", reply: "" };
  }
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("noopAgent() options must be a plain object.");
  }
  const prototype: unknown = Object.getPrototypeOf(options);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("noopAgent() options must be a plain object.");
  }
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== "string" || !ALLOWED_KEYS.has(key)) {
      const label = typeof key === "string" ? JSON.stringify(key) : String(key);
      throw new TypeError(`noopAgent() does not accept option ${label}.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(`noopAgent() option ${JSON.stringify(key)} must be a data property, not an accessor.`);
    }
  }

  const rawName: unknown = Object.getOwnPropertyDescriptor(options, "name")?.value;
  if (rawName !== undefined && (typeof rawName !== "string" || rawName.trim().length === 0)) {
    throw new TypeError("noopAgent() name must be a non-empty string.");
  }

  const rawKind: unknown = Object.getOwnPropertyDescriptor(options, "kind")?.value;
  if (rawKind !== undefined && rawKind !== "sandbox" && rawKind !== "direct") {
    throw new TypeError('noopAgent() kind must be "sandbox" or "direct".');
  }

  const rawReply: unknown = Object.getOwnPropertyDescriptor(options, "reply")?.value;
  if (rawReply !== undefined && typeof rawReply !== "string") {
    throw new TypeError("noopAgent() reply must be a string.");
  }

  return {
    name: rawName ?? "noop",
    kind: rawKind ?? "sandbox",
    reply: rawReply ?? "",
  };
}

/**
 * Zero-cost built-in Agent that performs no LLM calls, no network requests, no tool calls,
 * no Sandbox commands, and no file edits. Useful for checking that Evals do not award free
 * passes or baseline points to a 0-op Agent.
 */
export function noopAgent(options?: NoopAgentOptions & { readonly kind?: "sandbox" | undefined }): SandboxAgent;
export function noopAgent(options: NoopAgentOptions & { readonly kind: "direct" }): DirectAgent;
export function noopAgent(options?: NoopAgentOptions): SandboxAgent | DirectAgent;
export function noopAgent(options?: NoopAgentOptions): SandboxAgent | DirectAgent {
  const { name, kind, reply } = normalizeNoopAgentOptions(options);
  const send = async (): Promise<Turn> => ({
    status: "completed",
    events: [{ type: "message", role: "assistant", text: reply }],
  });

  if (kind === "direct") {
    return defineAgent({
      name,
      evidenceCoverage: completeEvidenceCoverage,
      send,
    });
  }

  const identity = { agent: name, version: "1", revision: "1" } as const;
  return defineSandboxAgent({
    name,
    evidenceCoverage: completeEvidenceCoverage,
    install: {
      identity,
      probe: NOOP_INSTALL_PROBE,
    },
    installers: [
      {
        identity,
        installMode: "verify-only",
      },
    ],
    send,
  });
}
