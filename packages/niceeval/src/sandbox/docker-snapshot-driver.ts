// @concord-file
// @concord-implements docs/feature/sandbox/architecture/providers/docker.md#before-cache-snapshot-driver
import { Effect } from "effect";
import type Docker from "dockerode";
import type { JsonValue } from "../shared/types.ts";
import { reportActivity } from "../runner/feedback/sink.ts";
import { digestOf, type BuildKey } from "./identity.ts";
import type { DockerfileProviderPlan, DockerImageProviderPlan } from "./layer.ts";
import { BeforeCacheSnapshotError, type BeforeCacheSnapshotDriver } from "./remote-snapshot/driver.ts";

export type DockerSnapshotPlan = DockerImageProviderPlan | DockerfileProviderPlan;

/** One local repository holds every snapshot; its tag is the ledger's snapshot name. */
const REPOSITORY = "niceeval-before-cache";
/** Differs from the kind of the images earlier versions committed, so their cleanup command never matches these. */
const KIND = "before-cache-snapshot";
const LABEL = {
  kind: "io.niceeval.cache.kind",
  name: "io.niceeval.cache.snapshot-name",
  domainId: "io.niceeval.cache.domain-id",
} as const;

const EXACT_IMAGE_ID = /^sha256:[a-f0-9]{64}$/u;

const statusOf = (cause: unknown): number | undefined =>
  typeof cause === "object" && cause !== null && "statusCode" in cause && typeof cause.statusCode === "number"
    ? cause.statusCode
    : undefined;

function failure(operation: string, cause?: unknown): BeforeCacheSnapshotError {
  if (cause instanceof BeforeCacheSnapshotError) return cause;
  const status = statusOf(cause);
  return new BeforeCacheSnapshotError({
    operation,
    reason: status === undefined ? "Docker snapshot operation failed" : `Docker answered with status ${status}`,
  });
}

/** dockerode is an optional peer: load it only when a Docker plan prepares its prefix. */
async function connect(): Promise<Docker> {
  const { default: Engine } = await import("dockerode");
  return new Engine();
}

const boundary = <A>(operation: string, run: (docker: Docker, signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: async (signal) => run(await connect(), signal),
    catch: (cause) => failure(operation, cause),
  });

async function inspectImage(docker: Docker, reference: string): Promise<Docker.ImageInspectInfo | undefined> {
  try {
    return await docker.getImage(reference).inspect();
  } catch (cause) {
    if (statusOf(cause) === 404) return undefined;
    throw cause;
  }
}

async function pullImage(docker: Docker, reference: string): Promise<void> {
  const stream: NodeJS.ReadableStream = await docker.pull(reference);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (cause: Error | null) => (cause === null ? resolve() : reject(cause)));
  });
}

/** Whether a byte stream contains one of the values, including across chunk boundaries. */
export async function streamContains(
  stream: AsyncIterable<Buffer | string>,
  values: readonly string[],
): Promise<boolean> {
  const needles = values.map((value) => Buffer.from(value)).filter((value) => value.length > 0);
  if (needles.length === 0) return false;
  const overlap = Math.max(...needles.map((value) => value.length)) - 1;
  let tail = Buffer.alloc(0);
  for await (const chunk of stream) {
    const bytes = Buffer.concat([tail, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
    if (needles.some((needle) => bytes.includes(needle))) return true;
    tail = Buffer.from(bytes.subarray(Math.max(0, bytes.length - overlap)));
  }
  return false;
}

/** Edits to one Dockerfile keep this reference, so its new prefixes replace the old ones. */
function baseReference(plan: DockerSnapshotPlan): string {
  if ("image" in plan) return plan.image;
  return `dockerfile:${digestOf({
    context: { ...plan.context },
    dockerfile: plan.dockerfile,
    target: plan.target ?? null,
    buildArgs: { ...plan.buildArgs },
    platform: plan.platform,
  })}`;
}

function builtImage(plan: DockerfileProviderPlan, builds: ReadonlyMap<BuildKey, JsonValue>): string | undefined {
  const locator = builds.get(plan.buildKey);
  return typeof locator === "string" ? locator : undefined;
}

export interface DockerSnapshotDriverServices {
  /** Identity of this daemon and image store, shared with the task image cache. */
  readonly executionDomainId: () => Promise<string>;
  readonly materializeImage: typeof import("./runtime.ts").materializeDockerImage;
}

export function makeDockerSnapshotDriver(
  services: DockerSnapshotDriverServices,
): BeforeCacheSnapshotDriver<DockerSnapshotPlan> {
  let domain: Promise<string> | undefined;
  const executionDomainId = (): Promise<string> => {
    domain ??= services.executionDomainId().catch((cause: unknown) => {
      domain = undefined;
      throw cause;
    });
    return domain;
  };
  const pulls = new Map<string, Promise<void>>();
  const pullOnce = (docker: Docker, reference: string): Promise<void> => {
    let pending = pulls.get(reference);
    if (pending === undefined) {
      reportActivity(`Pulling Docker image: ${reference}...`);
      pending = pullImage(docker, reference).finally(() => pulls.delete(reference));
      pulls.set(reference, pending);
    }
    return pending;
  };
  /** Only an image this driver committed in this store may be read back or removed. */
  const ownedName = async (image: Docker.ImageInspectInfo): Promise<string> => {
    const labels = image.Config?.Labels ?? {};
    const name = labels[LABEL.name];
    if (labels[LABEL.kind] !== KIND || name === undefined || labels[LABEL.domainId] !== (await executionDomainId()))
      throw new BeforeCacheSnapshotError({
        operation: "verify-owner",
        reason: "Docker image is not a NiceEval snapshot",
      });
    return name;
  };

  return {
    preserves: { disks: ["/"], memory: false },
    sourceUsableAfterSnapshot: true,
    // The daemon can finish a commit after the process that asked for it is gone.
    snapshotSettleMs: 300_000,
    baseGroup: (plan) => ("image" in plan ? plan.image : plan.buildKey),
    resolveBase: (plan, builds) =>
      boundary("resolve-base", async (docker) => {
        const reference = "image" in plan ? plan.image : builtImage(plan, builds);
        if (reference === undefined) throw failure("resolve-base");
        let image = await inspectImage(docker, reference);
        if (image === undefined && "image" in plan) {
          await pullOnce(docker, reference);
          image = await inspectImage(docker, reference);
        }
        if (image === undefined || !EXACT_IMAGE_ID.test(image.Id))
          return {
            _tag: "Ineligible" as const,
            code: "base-image-unverified" as const,
            reason: "Docker Base image does not resolve to an exact image ID",
          };
        const volumes = Object.keys(image.Config?.Volumes ?? {}).sort();
        if (volumes.length > 0)
          return {
            _tag: "Ineligible" as const,
            code: "mounted-state" as const,
            reason: `The image declares volumes, which a Docker snapshot does not contain: ${volumes.join(", ")}`,
          };
        return {
          _tag: "Resolved" as const,
          executionDomainId: await executionDomainId(),
          baseIdentity: image.Id,
          baseReference: baseReference(plan),
          keyScope: {
            cacheFormat: "niceeval-docker-cache/current",
            semanticIdentity: { capture: "outer-writable-rootfs" },
          },
        };
      }),
    createFromSnapshot: (plan, snapshotId, context) =>
      Effect.acquireRelease(
        services.materializeImage(plan, snapshotId, context).pipe(Effect.mapError(() => failure("restore"))),
        (owned) =>
          Effect.tryPromise({ try: () => owned.group.stop(), catch: () => failure("delete-instance") }).pipe(
            Effect.orDie,
          ),
      ),
    containsSensitive: (_plan, source, values) =>
      boundary("scan", async (docker) => {
        const container = docker.getContainer(source.group.primary.sandboxId);
        // The snapshot inherits the container's configuration as well as its files.
        const config = JSON.stringify((await container.inspect()).Config);
        if (values.some((value) => config.includes(value) || config.includes(JSON.stringify(value).slice(1, -1))))
          return true;
        const stream = (await container.export()) as NodeJS.ReadableStream & AsyncIterable<Buffer | string>;
        return streamContains(stream, values);
      }),
    createSnapshot: (_plan, source, name) =>
      boundary("create", async (docker, signal) => {
        const labels = { [LABEL.kind]: KIND, [LABEL.name]: name, [LABEL.domainId]: await executionDomainId() };
        const committed = (await docker.getContainer(source.group.primary.sandboxId).commit({
          repo: REPOSITORY,
          tag: name,
          pause: true,
          changes: Object.entries(labels).map(([key, value]) => `LABEL ${key}=${JSON.stringify(value)}`),
          abortSignal: signal,
        })) as { readonly Id?: string };
        if (committed.Id === undefined || !EXACT_IMAGE_ID.test(committed.Id)) throw failure("create");
        return { _tag: "Ready" as const, snapshotId: committed.Id };
      }),
    findSnapshot: (_plan, name) =>
      boundary("find", async (docker) => {
        const image = await inspectImage(docker, `${REPOSITORY}:${name}`);
        if (image === undefined) return { _tag: "Absent" as const };
        if ((await ownedName(image)) !== name) throw failure("find-ambiguous");
        return { _tag: "Ready" as const, snapshotId: image.Id };
      }),
    deleteSnapshot: (_plan, snapshotId) =>
      boundary("delete", async (docker) => {
        const image = await inspectImage(docker, snapshotId);
        if (image === undefined) return "absent" as const;
        const tag = `${REPOSITORY}:${await ownedName(image)}`;
        // An untagged image only remains as a layer parent of another image.
        if (!(image.RepoTags ?? []).includes(tag)) return "absent" as const;
        try {
          // Without force, Docker keeps layers that other images need and refuses while a container uses this one.
          await docker.getImage(tag).remove();
          return "deleted" as const;
        } catch (cause) {
          if (statusOf(cause) === 404) return "absent" as const;
          if (statusOf(cause) === 409) return "in-use" as const;
          throw cause;
        }
      }),
    instanceExists: (_plan, { sandboxId, snapshotId }) =>
      boundary("find-instance", async (docker) => {
        if (sandboxId === undefined) {
          const users = await docker.listContainers({ all: true, filters: { ancestor: [snapshotId] } });
          return users.length > 0;
        }
        try {
          await docker.getContainer(sandboxId).inspect();
          return true;
        } catch (cause) {
          if (statusOf(cause) === 404) return false;
          throw cause;
        }
      }),
  };
}

export const dockerSnapshotDriver = makeDockerSnapshotDriver({
  executionDomainId: async () =>
    (await (await import("./docker-task-build-cache.ts")).openDockerCacheDomain()).domainId,
  materializeImage: (plan, image, context) =>
    Effect.flatMap(
      Effect.promise(() => import("./runtime.ts")),
      (runtime) => runtime.materializeDockerImage(plan, image, context),
    ),
});
