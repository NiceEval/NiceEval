import type { StreamEvent } from "../o11y/types.ts";
import type { JsonValue } from "../shared/types.ts";
import { decodeJsonValue } from "../shared/json-value.ts";

/** Private capabilities prevent ordinary objects from impersonating conversation handles. */
const readers = new WeakMap<object, () => JsonValue>();
const projections = new WeakSet<object>();
export function bindConversationMaterial<T extends object>(handle: T, read: () => JsonValue): T {
  readers.set(handle, read);
  return handle;
}
/** Lets a wrapper of a handle stand for the same conversation. */
export function forwardConversationMaterial(from: object, to: object): void {
  const read = readers.get(from);
  if (read !== undefined) readers.set(to, read);
}
export function conversationMaterialOf(value: unknown): JsonValue | undefined {
  return typeof value === "object" && value !== null ? readers.get(value)?.() : undefined;
}
export function copyConversationProjection(from: object, to: object): void {
  if (projections.has(from)) projections.add(to);
}

interface ConversationTurn {
  readonly events: readonly StreamEvent[];
  readonly partial: readonly string[];
  readonly reply: string;
}

/** Lists each Session's Turns in order. Several Sessions are separate conversations, so each gets a marker. */
export function projectConversation(sessions: readonly (readonly ConversationTurn[])[]): JsonValue {
  const records: JsonValue[] = [];
  sessions.forEach((turns, index) => {
    if (sessions.length > 1) records.push({ kind: "session", session: index + 1 });
    projectTurns(turns, records);
  });
  const value = {
    kind: "conversation-material",
    records,
    omissions: [],
  };
  projections.add(value);
  return value;
}

function projectTurns(turns: readonly ConversationTurn[], records: JsonValue[]): void {
  for (const turn of turns) {
    if (turn.partial.length > 0) records.push({ kind: "partial", reasons: [...turn.partial] });
    let finalIndex = -1;
    turn.events.forEach((event, index) => {
      if (event.type === "message" && event.role === "assistant") finalIndex = index;
    });
    turn.events.forEach((event, index) => {
      if ((event.truncated?.length ?? 0) > 0 || (event.redacted?.length ?? 0) > 0)
        records.push({
          kind: "partial",
          eventIndex: index,
          truncated: event.truncated?.map((item) => ({ path: item.path, originalBytes: item.originalBytes })) ?? [],
          redacted: [...(event.redacted ?? [])],
        });
      function messageKind(): string {
        if (event.type === "message" && event.role === "user") return "user-input";
        if (index === finalIndex) return "final-reply";
        return "assistant-message";
      }
      if (event.type === "message")
        records.push({
          kind: messageKind(),
          text: event.text,
        });
      else if (event.type === "operation.started")
        records.push({
          kind: "tool-call",
          id: event.operationId,
          name: event.operation.name,
          input: event.operation.kind === "tool" ? JSON.stringify(event.operation.input) : "",
          status: "started",
        });
      else if (event.type === "operation.finished")
        records.push({
          kind: "tool-result",
          id: event.operationId,
          status: event.status,
          output: JSON.stringify(event.output ?? null),
        });
      else if (event.type === "input.requested")
        records.push({ kind: "input-request", request: decodeJsonValue(JSON.stringify(event.request)) });
    });
    if (finalIndex < 0 && turn.reply !== "") records.push({ kind: "final-reply", text: turn.reply });
  }
}

/** JSON Pointers of the projections inside captured material. */
export function conversationPaths(value: unknown, path = ""): readonly string[] {
  if (value === null || typeof value !== "object") return [];
  if (projections.has(value)) return [path];
  return Object.entries(value).flatMap(([key, child]) =>
    conversationPaths(child, `${path}/${key.replace(/~/gu, "~0").replace(/\//gu, "~1")}`),
  );
}

/** Material read back from an audit names its projections, because plain JSON cannot. */
export function markConversationProjection(value: object): void {
  projections.add(value);
}

/** Trim only authenticated projections; arbitrary author data and protected records stay intact. */
export function trimConversationMaterial<T>(material: T, maximumBytes: number, encode: (value: T) => string): T {
  if (maximumBytes === Infinity || !containsConversationMaterial(material)) return material;
  const candidates: {
    parent: Record<string, unknown>;
    key: string;
    text: string;
    path: string;
    priority: number;
    projection: { omissions: JsonValue[] };
  }[] = [];
  const clone = (value: unknown, path: string): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((child, index) => clone(child, `${path}/${index}`));
    // Judge images are opaque and have no own data properties.
    if (Reflect.ownKeys(value).length === 0) return value;
    const output = Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        clone(child, `${path}/${key.replace(/~/gu, "~0").replace(/\//gu, "~1")}`),
      ]),
    );
    if (projections.has(value)) {
      projections.add(output);
      const records = output.records as Record<string, unknown>[];
      const projection = output as { omissions: JsonValue[] };
      records.forEach((record, index) => {
        function retainedField() {
          switch (record.kind) {
            case "tool-result":
              return { key: "output", priority: 0 };
            case "tool-call":
              return { key: "input", priority: 1 };
            case "assistant-message":
              return { key: "text", priority: 2 };
            default:
              return undefined;
          }
        }
        const field = retainedField();
        if (field === undefined) return;
        const { key, priority } = field;
        if (key !== undefined && typeof record[key] === "string")
          candidates.push({
            parent: record,
            key,
            text: record[key],
            path: `${path}/records/${index}/${key}`,
            priority,
            projection,
          });
      });
    }
    return output;
  };
  const output = clone(material, "") as T;
  const size = () => new TextEncoder().encode(encode(output)).length;
  if (size() <= maximumBytes) return material;
  const length = (value: string) => new TextEncoder().encode(value).length;
  candidates.sort((a, b) => a.priority - b.priority || (a.priority < 2 ? length(b.text) - length(a.text) : 0));
  for (const candidate of candidates) {
    const points = Array.from(candidate.text);
    const originalBytes = length(candidate.text);
    const omissions = candidate.projection.omissions;
    const omissionIndex = omissions.length;
    const apply = (keep: number) => {
      const head = points.slice(0, Math.ceil(keep / 2)).join("");
      const tail = points.slice(points.length - Math.floor(keep / 2)).join("");
      const omittedBytes = originalBytes - length(head) - length(tail);
      candidate.parent[candidate.key] =
        `${head}[niceeval omitted ${omittedBytes} UTF-8 bytes at ${candidate.path}]${tail}`;
      omissions[omissionIndex] = { path: candidate.path, omittedBytes };
    };
    if (originalBytes <= length(`[niceeval omitted ${originalBytes} UTF-8 bytes at ${candidate.path}]`)) continue;
    apply(0);
    if (size() > maximumBytes) continue;
    let low = 0;
    let high = points.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      apply(middle);
      if (size() <= maximumBytes) low = middle;
      else high = middle - 1;
    }
    apply(low);
    break;
  }
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  };
  freeze(output);
  return output;
}

export function containsConversationMaterial(value: unknown): boolean {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    if (projections.has(current)) return true;
    seen.add(current);
    for (const child of Object.values(current)) pending.push(child);
  }
  return false;
}
