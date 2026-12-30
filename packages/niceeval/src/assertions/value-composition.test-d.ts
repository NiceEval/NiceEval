// Type-only consumer contracts, checked by package typecheck and excluded from runtime Unit collection.
import { expectTypeOf } from "vitest";
import {
  countWhere,
  equals,
  every,
  filterWhere,
  includes,
  mapEach,
  mapValue,
  nonEmpty,
  inOrder,
  or,
  not,
  and,
  satisfies,
  some,
  toolMatch,
  eventMatch,
  defineScoreMatch,
  type BooleanMatch,
  type CollectionValue,
} from "./match.ts";
import { defineContextMatch, type MaterialCollection } from "./context-match.ts";
import type { AssertionCheck, AssertionRequire } from "./api.ts";

// Compile against the unchanged public check overload, including collection subtypes.
declare const check: AssertionCheck<"pass">;
const subject = [1, 2] as readonly number[];
const counted = check(subject, countWhere(equals(0), equals(1))).require();
expectTypeOf(counted).toEqualTypeOf<Promise<readonly number[]>>();
const mapped = check(
  subject,
  mapEach((value: number) => value, equals(subject)),
).require();
expectTypeOf(mapped).toEqualTypeOf<Promise<readonly number[]>>();
const filtered = check(subject, filterWhere(equals(0), equals([]))).require();
expectTypeOf(filtered).toEqualTypeOf<Promise<readonly number[]>>();
const material = { state: "complete", items: [{ id: "first", value: 1 }] } as const;
const materialCount = check(material, countWhere(equals(1), equals(1))).require();
expectTypeOf(materialCount).toEqualTypeOf<Promise<typeof material>>();

type RecordedActor = { readonly kind: "actor"; readonly hp: number };
type GameEvent = { readonly kind: "event"; readonly actorsAtEnd: CollectionValue<RecordedActor> };
type GameMatchValue = GameEvent | RecordedActor;
const npcMatch = satisfies<GameMatchValue>("npc", (value) => value.kind === "actor");
declare const hp: (
  selector: BooleanMatch<GameMatchValue, GameMatchValue>,
  inner: BooleanMatch<CollectionValue<number>, CollectionValue<number>>,
) => unknown;
hp(npcMatch, countWhere(equals(0), equals(3)));
const actors: CollectionValue<RecordedActor> = [];
const actorsCount = check(actors, countWhere(npcMatch, equals(3))).require();
expectTypeOf(actorsCount).toEqualTypeOf<Promise<readonly RecordedActor[]>>();
const selector = satisfies<RecordedActor>("alive", (value) => value.hp > 0);
const selected = filterWhere(
  selector,
  mapEach((actor) => actor.hp, countWhere(equals(0), equals(3))),
);
expectTypeOf(selected).toEqualTypeOf<BooleanMatch<CollectionValue<RecordedActor>, CollectionValue<RecordedActor>>>();
check(
  actors,
  filterWhere(
    selector,
    mapEach((actor) => actor.hp, countWhere(equals(0), equals(3))),
  ),
);
const end = mapValue("末态人物", (event: GameEvent) => event.actorsAtEnd, countWhere(npcMatch, equals(3)));
expectTypeOf(end).toEqualTypeOf<BooleanMatch<GameEvent, GameEvent>>();

const stringOnly = satisfies<string>("string", () => true);
// @ts-expect-error A string-only item match cannot inspect number array subjects.
check(subject, countWhere(stringOnly, equals(0)));
filterWhere(
  selector,
  // @ts-expect-error Contextual projection items have the actor shape, without invented fields.
  mapEach((actor) => actor.missingField, countWhere(equals(0), equals(3))),
);

const ordered = check(subject, inOrder([equals(1), equals(2)])).require();
expectTypeOf(ordered).toEqualTypeOf<Promise<readonly number[]>>();
const materialOrder = check(material, inOrder([equals(1), equals(2)])).require();
expectTypeOf(materialOrder).toEqualTypeOf<Promise<typeof material>>();
const alternatives = check(subject, or(inOrder([equals(1), equals(2)]), inOrder([equals(2), equals(3)]))).require();
expectTypeOf(alternatives).toMatchTypeOf<Promise<readonly number[]>>();
expectTypeOf<Promise<readonly number[]>>().toMatchTypeOf<typeof alternatives>();
const negated = check(subject, not(inOrder([equals(1), equals(2)]))).require();
expectTypeOf(negated).toEqualTypeOf<Promise<readonly number[]>>();
const conjunction = check(subject, and(inOrder([equals(1), equals(2)]), inOrder([equals(2), equals(3)]))).require();
expectTypeOf(conjunction).toMatchTypeOf<Promise<readonly number[]>>();
expectTypeOf<Promise<readonly number[]>>().toMatchTypeOf<typeof conjunction>();
const reusableSequence = inOrder([equals(1), equals(2)]);
const reused = check(subject, reusableSequence).require();
expectTypeOf(reused).toEqualTypeOf<Promise<readonly number[]>>();

type OrderedGameEvent = { readonly type: "heard" | "movement"; readonly actorId: string; readonly adopted: boolean };
const heard = satisfies<OrderedGameEvent>("heard", (event) => event.type === "heard");
const adoptedMovement = satisfies<OrderedGameEvent>(
  "adopted movement",
  (event) => event.type === "movement" && event.adopted,
);
declare const gameEvents: readonly OrderedGameEvent[];
declare const gameMaterials: MaterialCollection<OrderedGameEvent>;
const eventOrder = check(gameEvents, inOrder([heard, adoptedMovement])).require();
expectTypeOf(eventOrder).toEqualTypeOf<Promise<readonly OrderedGameEvent[]>>();
const eventMaterialOrder = check(gameMaterials, inOrder([heard, adoptedMovement])).require();
expectTypeOf(eventMaterialOrder).toEqualTypeOf<Promise<MaterialCollection<OrderedGameEvent>>>();
const sequence: BooleanMatch<CollectionValue<OrderedGameEvent>, CollectionValue<OrderedGameEvent>> = inOrder([
  heard,
  adoptedMovement,
]);
const contextual = defineContextMatch<
  { events(): MaterialCollection<OrderedGameEvent> },
  CollectionValue<OrderedGameEvent>
>({
  name: "events",
  read: (ctx) => ({ state: "available", value: ctx.events() }),
  match: sequence,
});
// @ts-expect-error Context readers cannot be sequence steps.
inOrder([contextual, contextual]);
// @ts-expect-error Tool and value domains cannot mix.
inOrder([toolMatch("tool"), equals(1)]);
// @ts-expect-error Event and value domains cannot mix.
inOrder([eventMatch("message"), equals(1)]);
// @ts-expect-error Managed domains cannot mix.
inOrder([eventMatch("message"), toolMatch("tool")]);
// @ts-expect-error Scores are not Boolean steps.
inOrder([defineScoreMatch<number>({ name: "score", score: () => 1 }), equals(1)]);
// @ts-expect-error A sequence needs at least two steps.
inOrder([equals(1)]);
// @ts-expect-error Structural lookalikes cannot forge the Match brand.
inOrder([{ name: "raw", kind: "boolean", domain: "value" }, equals(1)]);
// @ts-expect-error String-only steps cannot consume a number collection.
check(subject, inOrder([stringOnly, stringOnly]));
// @ts-expect-error Every step must consume the same item type.
inOrder([heard, stringOnly]);

// every, some, nonEmpty composition & AssertionRequire
declare const requireAssert: AssertionRequire;
const strings = ["ok", "ok-2"] as readonly string[];
const allMatch = check(strings, and(nonEmpty(), every(includes("ok")))).require();
expectTypeOf(allMatch).toMatchTypeOf<Promise<readonly string[]>>();
expectTypeOf<Promise<readonly string[]>>().toMatchTypeOf<typeof allMatch>();
const someMatch = check(strings, some(includes("ok"))).require();
expectTypeOf(someMatch).toEqualTypeOf<Promise<readonly string[]>>();
const materialEvery = check(material, every(equals(1))).require();
expectTypeOf(materialEvery).toEqualTypeOf<Promise<typeof material>>();
// @ts-expect-error String-only item match cannot inspect number collections.
check(subject, every(stringOnly));
// @ts-expect-error String-only item match cannot inspect number collections even inside and(nonEmpty(), ...).
check(subject, and(nonEmpty(), every(stringOnly)));
// @ts-expect-error String-only item match cannot inspect number collections.
check(subject, some(stringOnly));
const requiredVal = requireAssert(strings, and(nonEmpty(), every(includes("ok")))).label("all ok");
expectTypeOf(requiredVal).toMatchTypeOf<PromiseLike<readonly string[]>>();
const reusableAllPassed = and(nonEmpty(), every(equals("passed")));
const reusedCollectionCheck = check(strings, reusableAllPassed).require();
expectTypeOf(reusedCollectionCheck).toMatchTypeOf<Promise<readonly string[]>>();
const requiredScore = requireAssert(1, defineScoreMatch<number>({ name: "score", score: () => 1 }), 0.8);
const skillLoadedAny = eventMatch("skill.loaded");
const skillLoadedExact = eventMatch("skill.loaded", { skill: "logseq-cli" });
const skillLoadedPattern = eventMatch("skill.loaded", { skill: includes("logseq") });
inOrder([skillLoadedExact, eventMatch("operation.started")]);
expectTypeOf(skillLoadedAny).toEqualTypeOf(skillLoadedPattern);
// @ts-expect-error Skill filter only accepts a string or string BooleanMatch.
eventMatch("skill.loaded", { skill: 42 });
// @ts-expect-error Skill filter cannot accept a tool-domain Match.
eventMatch("skill.loaded", { skill: toolMatch("shell") });

const contextAny = eventMatch("context.injected");
const contextExact = eventMatch("context.injected", { source: "SessionStart", text: includes("policy") });
const contextSourceMatch = eventMatch("context.injected", { source: includes("Start") });
expectTypeOf(contextAny).toEqualTypeOf(contextExact);
expectTypeOf(contextAny).toEqualTypeOf(contextSourceMatch);
// @ts-expect-error context.injected text filter requires a string BooleanMatch, not a raw string.
eventMatch("context.injected", { text: "policy" });
// @ts-expect-error context.injected source filter cannot accept a tool-domain Match.
eventMatch("context.injected", { source: toolMatch("shell") });

const compactionAny = eventMatch("compaction");
const compactionExact = eventMatch("compaction", { reason: "token-limit" });
const compactionMatch = eventMatch("compaction", { reason: includes("limit") });
expectTypeOf(compactionAny).toEqualTypeOf(compactionExact);
expectTypeOf(compactionAny).toEqualTypeOf(compactionMatch);
// @ts-expect-error compaction reason filter only accepts a string or string BooleanMatch.
eventMatch("compaction", { reason: 42 });

const subagentAny = eventMatch("subagent");
const subagentExact = eventMatch("subagent", { name: "researcher", state: "completed" });
const subagentMatch = eventMatch("subagent", { name: includes("research"), state: "started" });
expectTypeOf(subagentAny).toEqualTypeOf(subagentExact);
expectTypeOf(subagentAny).toEqualTypeOf(subagentMatch);
// @ts-expect-error subagent state only allows started, completed, or failed.
eventMatch("subagent", { state: "rejected" });
// @ts-expect-error subagent name filter cannot accept a tool-domain Match.
eventMatch("subagent", { name: toolMatch("shell") });

const inputAny = eventMatch("input.requested");
const inputExact = eventMatch("input.requested", { prompt: includes("Approve"), action: "shell" });
const inputActionMatch = eventMatch("input.requested", { action: includes("sh") });
expectTypeOf(inputAny).toEqualTypeOf(inputExact);
expectTypeOf(inputAny).toEqualTypeOf(inputActionMatch);
// @ts-expect-error input.requested prompt filter requires a string BooleanMatch, not a raw string.
eventMatch("input.requested", { prompt: "Approve" });
// @ts-expect-error input.requested action filter only accepts a string or string BooleanMatch.
eventMatch("input.requested", { action: 123 });

const errorAny = eventMatch("error");
const errorMatch = eventMatch("error", { message: includes("timeout") });
expectTypeOf(errorAny).toEqualTypeOf(errorMatch);
// @ts-expect-error error message filter requires a string BooleanMatch, not a raw string.
eventMatch("error", { message: "timeout" });

inOrder([contextExact, subagentMatch, compactionExact, inputExact, errorMatch]);
and(subagentMatch, eventMatch("subagent", { state: "started" }));
or(compactionAny, errorAny);

expectTypeOf(requiredScore).toMatchTypeOf<PromiseLike<number>>();
