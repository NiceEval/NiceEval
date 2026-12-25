import type { Turn } from "../agents/types.ts";
import { encodeExactJson } from "../record/family/interaction-log/definition.ts";

const exactTurns = new WeakSet<Turn>();

/**
 * Takes the Turn away from the Adapter when it returns. An Adapter may keep one state object, change it on every
 * call and return it each time; author code and Records must not see those later changes.
 *
 * `data` is frozen because the author and the interaction log share it. A value without an exact JSON form stays the
 * Adapter's own object, since a copy could be a different value; `isExactTurn` then refuses it for the log.
 */
export function snapshotTurn(turn: Turn): Turn {
  let exact = true;
  const copy = <Value>(value: Value): Value => {
    if (value === undefined) return value;
    try {
      return JSON.parse(encodeExactJson(value)) as Value;
    } catch {
      exact = false;
      return value;
    }
  };
  const { data, events, usage, evidenceCoverage } = turn;
  const frozen = copy(data);
  if (exact) deepFreeze(frozen);
  const snapshot: Turn = {
    ...turn,
    events: copy(events),
    ...(data === undefined ? {} : { data: frozen }),
    ...(usage === undefined ? {} : { usage: copy(usage) }),
    ...(evidenceCoverage === undefined ? {} : { evidenceCoverage: copy(evidenceCoverage) }),
  };
  if (exact) exactTurns.add(snapshot);
  return snapshot;
}

export const isExactTurn = (turn: Turn): boolean => exactTurns.has(turn);

function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}
