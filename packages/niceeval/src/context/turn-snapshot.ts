import type { Turn } from "../agents/types.ts";
import { encodeExactJson } from "../record/family/interaction-log/definition.ts";
import type { SendFailure } from "./send-failures.ts";

const exactTurns = new WeakSet<Turn>();
const inexactFailures = new WeakSet<SendFailure>();

/** A separate equal value, or the same object when it has no exact JSON form and a copy could differ. */
function exactCopy<Value>(value: Value): { readonly value: Value; readonly exact: boolean } {
  if (value === undefined) return { value, exact: true };
  try {
    return { value: JSON.parse(encodeExactJson(value)) as Value, exact: true };
  } catch {
    return { value, exact: false };
  }
}

/**
 * Takes the Turn away from the Adapter when it returns. An Adapter may keep one state object, change it on every
 * call and return it each time; author code and Records must not see those later changes.
 *
 * The author may change `data`: the interaction log is encoded before the author gets the Turn. `isExactTurn` refuses
 * a Turn for the log when one of its values has no exact JSON form.
 */
export function snapshotTurn(turn: Turn): Turn {
  let exact = true;
  const copy = <Value>(value: Value): Value => {
    const copied = exactCopy(value);
    exact &&= copied.exact;
    return copied.value;
  };
  const { data, events, usage, evidenceCoverage } = turn;
  const snapshot: Turn = {
    ...turn,
    events: copy(events),
    ...(data === undefined ? {} : { data: copy(data) }),
    ...(usage === undefined ? {} : { usage: copy(usage) }),
    ...(evidenceCoverage === undefined ? {} : { evidenceCoverage: copy(evidenceCoverage) }),
  };
  if (exact) exactTurns.add(snapshot);
  return snapshot;
}

/** The same for a call that failed: an Adapter may reuse its event list for the call that replaces this one. */
export function snapshotSendFailure(failure: SendFailure): SendFailure {
  const { events, usage } = failure;
  // A failure can be an Error, and its class is attached under keys that a spread would lose.
  const own = Object.getOwnPropertyDescriptors(failure) as PropertyDescriptorMap;
  const copies = { events: exactCopy(events), usage: exactCopy(usage) };
  if (events !== undefined) own.events = { value: copies.events.value, enumerable: true };
  if (usage !== undefined) own.usage = { value: copies.usage.value, enumerable: true };
  const snapshot = Object.create(Object.getPrototypeOf(failure) as object | null, own) as SendFailure;
  if (!copies.events.exact || !copies.usage.exact) inexactFailures.add(snapshot);
  return snapshot;
}

export const isExactTurn = (turn: Turn): boolean => exactTurns.has(turn);

/** False when the snapshot still shares a value with the Adapter, which can change it. */
export const isExactSendFailure = (failure: SendFailure): boolean => !inexactFailures.has(failure);
