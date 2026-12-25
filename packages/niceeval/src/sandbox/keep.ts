// Provider-owned retained-scene commands and in-run suspension.
import type { Sandbox } from "../types.ts";
import { sandboxCapabilities } from "./backend.ts";

export async function suspendSandbox(sandbox: Sandbox): Promise<void> {
  const suspend = sandboxCapabilities(sandbox).suspend;
  if (suspend._tag === "Unsupported") {
    throw new Error(`sandbox provider has no suspend capability (sandboxId=${sandbox.sandboxId})`);
  }
  await suspend.value();
}

/** Live-scene command for --pause-on-failure, before suspension. */
export function nativeEnterCommand(provider: string, sandboxId: string): string | undefined {
  switch (provider) {
    case "docker":
      return `docker exec -it ${sandboxId} /bin/bash`;
    case "instabox":
      return `instabox ssh ${sandboxId}`;
    case "e2b":
      return `e2b sandbox connect ${sandboxId}`;
    default:
      return undefined;
  }
}

/** Only providers declaring retention have a retained-scene command contract. */
export function retainedSandboxCommands(
  provider: string,
  sandboxId: string,
): {
  readonly nativeCommand: string;
  readonly cleanCommand: string;
} {
  switch (provider) {
    case "docker":
      return {
        nativeCommand: `docker start ${sandboxId} && docker exec -it ${sandboxId} /bin/bash`,
        cleanCommand: `docker rm -f ${sandboxId}`,
      };
    case "e2b":
      return { nativeCommand: `e2b sandbox connect ${sandboxId}`, cleanCommand: `e2b sandbox kill ${sandboxId}` };
    default:
      throw new Error(`sandbox provider "${provider}" has no retained-scene native command contract`);
  }
}
