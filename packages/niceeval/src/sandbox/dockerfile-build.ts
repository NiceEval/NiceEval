// 单 Dockerfile case 的 Run 级按需构建：产出内容寻址的 Docker image tag。
// 构建只发生在 build coordinator；attempt 只消费 locator。
// 契约单源：docs/feature/sandbox/architecture/case.md「按需构建单 Sandbox」「Run 级构建协调」。

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { Data, Effect } from "effect";
import {
  materializationScopeId,
  sandboxBuildRef,
  type SandboxBuildArtifactSource,
  type SandboxBuildExecutionContext,
  type SandboxBuildProvider,
  type SandboxBuildWork,
} from "./build-coordinator.ts";
import { computeCaseKey, type BuildKey, type CaseKey } from "./identity.ts";
import { dockerTaskBuildAuthorityFingerprintEffect, makeTaskBuildCacheService } from "./docker-task-build-cache.ts";
import {
  DOCKERFILE_MATERIALIZER_REVISION,
  resolveDockerfileBuildIdentity,
  type DockerfileBuildIdentity,
} from "./dockerfile-identity.ts";
import type { SandboxLocation } from "./layer.ts";

export { DOCKERFILE_MATERIALIZER_REVISION } from "./dockerfile-identity.ts";

export interface DockerfileBuildDetails {
  readonly contextDir: string;
  readonly dockerfilePath: string;
  readonly dockerfile: string;
  readonly buildArgs: Readonly<globalThis.Record<string, string>>;
  readonly target: string | undefined;
  readonly platform: string;
}

export interface DockerfileBuildCollection {
  readonly buildKey: BuildKey;
  readonly caseKey: CaseKey;
  readonly work: SandboxBuildWork;
  readonly details: DockerfileBuildDetails;
}

export class DockerfileBuildCollectionError extends Data.TaggedError("DockerfileBuildCollectionError")<{
  readonly message: string;
}> {}

/** ProviderModule 的 typed Dockerfile 收集入口；不从作者输入逆向重建计划。 */
export function collectDockerfileBuildFromIdentity(input: {
  readonly profile: string;
  readonly context: SandboxLocation;
  readonly dockerfile: string;
  readonly buildArgs: Readonly<Record<string, string>>;
  readonly target: string | undefined;
  readonly platform: string;
  readonly expected: DockerfileBuildIdentity;
}): Effect.Effect<DockerfileBuildCollection, DockerfileBuildCollectionError> {
  return Effect.gen(function* () {
    const context = input.context._tag === "Url" ? new URL(input.context.value) : input.context.value;
    const identity = yield* resolveDockerfileBuildIdentity({
      context,
      dockerfile: input.dockerfile,
      buildArgs: input.buildArgs,
      target: input.target,
      platform: input.platform,
      baseDir: process.cwd(),
      label: `sandbox profile ${input.profile}`,
    }).pipe(Effect.mapError((cause) => new DockerfileBuildCollectionError({ message: cause.message })));
    if (identity.buildKey !== input.expected.buildKey) {
      return yield* Effect.fail(
        new DockerfileBuildCollectionError({
          message: "Dockerfile build inputs changed after physical planning. Restart the Run to plan the new inputs.",
        }),
      );
    }
    const authorityFingerprint = yield* dockerTaskBuildAuthorityFingerprintEffect.pipe(
      Effect.mapError(
        (cause) =>
          new DockerfileBuildCollectionError({ message: cause instanceof Error ? cause.message : String(cause) }),
      ),
    );
    return yield* Effect.try({
      try: () => {
        const caseKey = computeCaseKey({
          caseKind: "on-demand-build",
          materializerRevision: DOCKERFILE_MATERIALIZER_REVISION,
          buildKeys: [identity.buildKey],
          caseParams: { provider: "docker", profile: input.profile, buildKey: identity.buildKey },
        });
        const details: DockerfileBuildDetails = {
          contextDir: identity.contextDir,
          dockerfilePath: identity.dockerfilePath,
          dockerfile: identity.dockerfile,
          buildArgs: input.buildArgs,
          target: input.target,
          platform: input.platform,
        };
        const scopeId = materializationScopeId({
          providerFamily: "docker",
          authorityFingerprint,
          materializationProtocolVersion: 1,
        });
        return {
          buildKey: identity.buildKey,
          caseKey,
          details,
          work: {
            ref: sandboxBuildRef(scopeId, identity.buildKey),
            scopeId,
            buildKey: identity.buildKey,
            provider: "docker",
            label: `docker:dockerfile:${input.profile}`,
            inputs: {
              kind: "dockerfile",
              profile: input.profile,
              platform: input.platform,
              context: identity.contextDir,
              dockerfile: identity.dockerfilePath,
              contextFilterRules: identity.contextFilterRules,
              args: input.buildArgs,
            },
          },
        };
      },
      catch: (cause) =>
        new DockerfileBuildCollectionError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });
}

/** collection 同批创建 provider，避免从公开 JsonValue provenance 反解本地绝对路径。 */
export function dockerfileBuildProvider(collections: readonly DockerfileBuildCollection[]): SandboxBuildProvider {
  const details = new Map(collections.map((collection) => [collection.buildKey, collection.details]));
  const cache = makeTaskBuildCacheService();

  const source = (work: SandboxBuildWork, tag: string, origin: "cache" | "build"): SandboxBuildArtifactSource => ({
    locator: tag,
    source: origin,
    acquireUse: async () => {
      const lease = await cache.acquireUse(work.buildKey, tag, buildManifestDigest(work));
      return { locator: tag, release: () => lease.release() };
    },
    release() {},
  });

  const detailFor = (work: SandboxBuildWork): DockerfileBuildDetails => {
    const detail = details.get(work.buildKey);
    if (detail === undefined) {
      throw new Error(`unknown Dockerfile BuildKey ${work.buildKey.slice(0, 12)}…`);
    }
    return detail;
  };

  return {
    async lookup(work) {
      detailFor(work);
      const tag = dockerBuildTag(work.buildKey);
      return (await cache.lookup(work.buildKey, tag, buildManifestDigest(work)))
        ? { _tag: "Hit", source: source(work, tag, "cache") }
        : { _tag: "Miss" };
    },
    async build(work, ctx) {
      const tag = dockerBuildTag(work.buildKey);
      await runDockerBuild(detailFor(work), tag, ctx);
      await cache.publish(work.buildKey, tag, buildManifestDigest(work), ctx.operationId);
      return source(work, tag, "build");
    },
  };
}

function buildManifestDigest(work: SandboxBuildWork): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        scopeId: work.scopeId,
        buildKey: work.buildKey,
        provider: work.provider,
        inputs: work.inputs,
      }),
    )
    .digest("hex");
}

export function routeBuildProviders(
  routes: ReadonlyMap<import("./build-coordinator.ts").SandboxBuildRef, SandboxBuildProvider>,
): SandboxBuildProvider {
  const providerFor = (work: SandboxBuildWork): SandboxBuildProvider => {
    const provider = routes.get(work.ref);
    if (provider === undefined)
      throw new Error(`no sandbox build provider for BuildKey ${work.buildKey.slice(0, 12)}…`);
    return provider;
  };
  return {
    lookup: (work, signal) => providerFor(work).lookup(work, signal),
    build: (work, ctx) => providerFor(work).build(work, ctx),
    async cancel(work) {
      await providerFor(work).cancel?.(work);
    },
  };
}

export function dockerBuildTag(buildKey: BuildKey): string {
  return `niceeval-build:${buildKey.slice(0, 32)}`;
}

async function runDockerBuild(
  details: DockerfileBuildDetails,
  tag: string,
  ctx: SandboxBuildExecutionContext,
): Promise<void> {
  const buildArgs = [
    "--platform",
    details.platform,
    "--file",
    details.dockerfilePath,
    "--tag",
    tag,
    ...Object.entries(details.buildArgs).flatMap(([key, value]) => ["--build-arg", `${key}=${value}`]),
    ...(details.target !== undefined ? ["--target", details.target] : []),
    details.contextDir,
  ];
  await runBuildCommand("docker", ["build", ...buildArgs], ctx.signal);
}

const BUILD_STDERR_LIMIT = 64 * 1024;

/**
 * 运行会持续输出进度的 builder CLI。stdout 必须主动 drain：若只创建 pipe 却无人读取，
 * Docker/BuildKit 写满 OS pipe buffer 后会永久阻塞，看起来像一个无 CPU 的超长构建。
 * stderr 只保留尾部用于失败诊断，避免长构建把进度输出无限堆进内存。
 */
export function runBuildCommand(command: string, args: readonly string[], signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let stderr = "";
    child.stdout?.resume();
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > BUILD_STDERR_LIMIT) stderr = stderr.slice(-BUILD_STDERR_LIMIT);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} failed (${code ?? "signal"}): ${stderr.trim()}`));
    });
  });
}
