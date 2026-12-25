import { defineAdapter } from "niceeval";
import type { AdapterUsageInput } from "niceeval/adapter";

export const externalUsage = defineAdapter({
  name: "external-usage",
  behaviorRevision: "1",
  create(ctx) {
    return {
      record: (usage: AdapterUsageInput) => ctx.recordUsage(usage),
      finishUsage() { ctx.sealUsage({ state: "complete" }); },
    };
  },
});
