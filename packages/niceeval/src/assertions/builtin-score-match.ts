import {
  defineScoreMatchWithDefaultCallBudget,
  type ManagedScoreMatchOptions,
  type ScoreMatch,
  type ScoreMatchLlmFailure,
} from "./match.ts";
import { ordinaryJudgeIdentity } from "../runner/judge-identity.ts";
import { canonicalScoreMatchAuditJson } from "./score-match-audit.ts";
import { InspectionSha256 } from "../inspection/bytes.ts";

/** Built-in recipes derive their identity from actual declarations and library behavior. */
export function defineBuiltinScoreMatch<T, E = ScoreMatchLlmFailure>(
  options: Omit<ManagedScoreMatchOptions<T, E>, "version">,
  hasDefaultCallBudget = true,
): ScoreMatch<T> {
  const version = builtinScoreMatchVersion(options.name, options.config, ordinaryJudgeIdentity());
  return defineScoreMatchWithDefaultCallBudget({ ...options, version }, hasDefaultCallBudget);
}

/** A sealed definition carries this version only if a built-in recipe wrote it, with its own scoring callback. */
export function builtinScoreMatchVersion(name: string, config: unknown, ordinaryJudge: unknown): string {
  const content = canonicalScoreMatchAuditJson({ name, config, judge: ordinaryJudge });
  return new InspectionSha256().update(new TextEncoder().encode(content)).digestHex();
}
