// Type-only consumer contracts, checked by package typecheck and excluded from runtime Unit collection.
import { expectTypeOf } from "vitest";
import type { AttemptPluginContext, PluginInstance } from "./contracts.ts";
import { definePlugin } from "./contracts.ts";

interface Options {
  readonly cohort: string;
}

// @feature docs/feature/plugins/library.md
const withSkill = definePlugin((options: Options) => ({
  name: "memory",
  key: options.cohort,
  identity: { cohort: options.cohort },
  requires: { evalGroup: true },
  agent: { skills: [{ kind: "local", path: "./skills/memory" }] },
}));
expectTypeOf(withSkill).toEqualTypeOf<(options: Options) => PluginInstance<"experiment">>();

const withHook = definePlugin((options: Options) => ({
  name: "hook",
  identity: { cohort: options.cohort },
  requires: { evalGroup: true },
  attempt: {
    before(context) {
      expectTypeOf(context.evalGroup).toEqualTypeOf<NonNullable<AttemptPluginContext["evalGroup"]>>();
    },
  },
}));
expectTypeOf(withHook).returns.toEqualTypeOf<PluginInstance>();

definePlugin({
  name: "plain",
  identity: {},
  agent: { skills: [{ kind: "local", path: "./skills/memory" }] },
});
definePlugin({
  name: "plain-hook",
  identity: {},
  attempt: {
    before(context) {
      expectTypeOf(context).toEqualTypeOf<AttemptPluginContext>();
    },
  },
});
// @ts-expect-error An unknown Skill kind stays an error in a factory.
definePlugin((options: Options) => ({
  name: options.cohort,
  identity: {},
  agent: { skills: [{ kind: "nope", path: "./skills/memory" }] },
}));
// @ts-expect-error A Plugin must contribute at least one behavior.
definePlugin((options: Options) => ({ name: options.cohort, identity: {} }));
// @ts-expect-error A Plugin must contribute at least one behavior.
definePlugin({ name: "empty", identity: {} });
