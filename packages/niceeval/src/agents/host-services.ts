import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { ProgressUpdate } from "../shared/types.ts";
import type { Agent } from "./types.ts";

export interface AgentHostServiceContext {
  readonly signal: AbortSignal;
  progress(update: ProgressUpdate): void;
}

/**
 * Invocation-scoped host service declared by an Adapter (for example, a local CLI relay).
 * Services with the same `key` are acquired once per Invocation via Effect Scope when an
 * Experiment has fresh Attempts to execute, and released automatically when the Invocation ends.
 * Never enters execution or carry identity.
 */
export interface AgentHostService {
  readonly key: string;
  readonly start: (context: AgentHostServiceContext) => Effect.Effect<void, unknown, Scope.Scope>;
}

const agentHostServices = new WeakMap<Agent, readonly AgentHostService[]>();

/** @internal Attaches Invocation-scoped host services to an Agent instance. */
export function registerAgentHostServices<T extends Agent>(agent: T, services: readonly AgentHostService[]): T {
  if (services.length > 0) {
    agentHostServices.set(agent, Object.freeze([...services]));
  }
  return agent;
}

/** @internal Reads Invocation-scoped host services declared on an Agent, if any. */
export function agentHostServicesOf(agent: Agent | undefined): readonly AgentHostService[] | undefined {
  return agent === undefined ? undefined : agentHostServices.get(agent);
}
