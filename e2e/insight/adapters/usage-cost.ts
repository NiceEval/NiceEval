import { defineAdapter } from "niceeval";
import type { AdapterUsageInput } from "niceeval/adapter";

export const usageCost = defineAdapter({
  name: "usage-cost",
  behaviorRevision: "1",
  create(ctx) {
    return {
      record: (usage: AdapterUsageInput) => ctx.recordUsage(usage),
      finishUsage() {
        ctx.sealUsage({ state: "complete" });
      },
    };
  },
});
