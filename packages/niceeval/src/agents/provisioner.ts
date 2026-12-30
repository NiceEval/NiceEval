// Agent Install 协议实现:probe → 缺失时按 identity 配对 installer → install → 同一 probe 复检。
// 契约单源:docs/feature/adapters/architecture/agent-install.md
//
// Runner 接线(run.ts / attempt.ts)由串行合流节点完成;本模块导出可调用的 Install API、
// Run 级 prepare single-flight 协调器,以及给 configHash 用的身份投影。

import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { Data, Deferred, Effect, Exit, Option, Result, Schema } from "effect";
import type { Sandbox, SandboxOperations } from "../sandbox/types.ts";
import { createNiceEvalCredentials } from "../credentials/index.ts";
import { createSandboxCommandTarget, SandboxCommandExitError } from "../sandbox/operations.ts";
import { isRegisteredSandboxContent, prepareRegisteredSandboxContentFile } from "../sandbox/content.ts";
import type { SandboxCommandContext, SandboxCommandTarget } from "../sandbox/commands.ts";
import type {
  AgentArtifactPlatform,
  AgentInstall,
  AgentIdentity,
  AgentInstaller,
  AgentStagedArtifact,
} from "./types.ts";
import type { AgentInstallFact } from "../record/family/agent-install/schema.ts";

/** Run 级开放 activity key;落盘形状由 Record timing 线拥有。 */
export const AGENT_ARTIFACT_PREPARE_ACTIVITY = "agent.artifact.prepare" as const;

/**
 * Timing recorder 钩子:Record 线尚未合流时可为 no-op / 注入测试观察器。
 * Runner 接线后传入真实 Run 级 recorder,把 prepare 记为 `agent.artifact.prepare`。
 */
export interface ArtifactPrepareTimingHook {
  activity<A, E, R>(
    key: typeof AGENT_ARTIFACT_PREPARE_ACTIVITY,
    attrs: { identity: AgentIdentity; platform: AgentArtifactPlatform; cacheKey: string },
    run: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R>;
}

export interface AgentInstallContext {
  /** Run 级 prepare 协调器;多 attempt 应共享同一实例。 */
  readonly coordinator: Option.Option<ArtifactPrepareCoordinator>;
  /** ProviderPlan 已经确定的目标平台；实际 uname/ldd 只负责验证它，不反向决定制品。 */
  readonly targetPlatform: AgentArtifactPlatform;
  readonly signal: AbortSignal;
  readonly redactReason?: (text: string) => string;
  readonly recordFact?: (fact: AgentInstallFact) => void;
  progress(update: { message: string }): void;
}

export type AgentInstallResult =
  | { readonly outcome: "hit"; readonly identity: AgentIdentity }
  | {
      readonly outcome: "repaired";
      readonly identity: AgentIdentity;
      readonly installMode: "staged" | "sandbox-network";
      readonly targetPlatform: AgentArtifactPlatform;
    }
  | {
      readonly outcome: "installed";
      readonly identity: AgentIdentity;
      readonly installMode: "staged";
      readonly targetPlatform: AgentArtifactPlatform;
      readonly artifact: AgentStagedArtifact;
    }
  | {
      readonly outcome: "installed";
      readonly identity: AgentIdentity;
      readonly installMode: "sandbox-network";
      readonly targetPlatform: AgentArtifactPlatform;
    };

export type AgentInstallFailureReason =
  | "coordinator-missing"
  | "probe-failed"
  | "installer-missing"
  | "verify-only"
  | "platform-detect-failed"
  | "platform-unsupported"
  | "artifact-prepare-failed"
  | "artifact-invalid"
  | "install-failed"
  | "recheck-missed";

/** Runner 的 agent.install 失败通道；attempt 层只消费这一种具名 ADT。 */
export class AgentInstallError extends Data.TaggedError("AgentInstallError")<{
  readonly reason: AgentInstallFailureReason;
  readonly phase: "probe" | "installer" | "install" | "recheck";
  readonly identity: AgentIdentity;
  readonly message: string;
}> {}

export class SandboxTargetVerificationError extends Data.TaggedError("SandboxTargetVerificationError")<{
  readonly planned: AgentArtifactPlatform;
  readonly actual: AgentArtifactPlatform | { readonly _tag: "Unreadable"; readonly detail: string };
  readonly message: string;
}> {}

/** Sandbox create 后的单一平台核验；planning 决定目标，本函数不得反向改写计划。 */
export function verifySandboxTargetPlatform(
  sandbox: SandboxOperations,
  planned: AgentArtifactPlatform,
): Effect.Effect<AgentArtifactPlatform, SandboxTargetVerificationError> {
  return Effect.tryPromise({
    try: () => detectSandboxPlatform(sandbox),
    catch: (cause) =>
      new SandboxTargetVerificationError({
        planned,
        actual: { _tag: "Unreadable", detail: errorMessage(cause) },
        message: `Cannot verify Sandbox platform against planned target ${platformKey(planned)}: ${errorMessage(cause)}`,
      }),
  }).pipe(
    Effect.flatMap((actual) =>
      platformKey(actual) === platformKey(planned)
        ? Effect.succeed(actual)
        : Effect.fail(
            new SandboxTargetVerificationError({
              planned,
              actual,
              message: `Sandbox platform ${platformKey(actual)} does not match planned target ${platformKey(planned)}.`,
            }),
          ),
    ),
  );
}

const AgentStagedArtifactShape = Schema.Struct({
  platform: Schema.Union([
    Schema.Struct({
      _tag: Schema.Literal("Linux"),
      os: Schema.Literal("linux"),
      arch: Schema.Trimmed.check(Schema.isNonEmpty()),
      libc: Schema.Literals(["gnu", "musl"]),
    }),
    Schema.Struct({
      _tag: Schema.Literal("Darwin"),
      os: Schema.Literal("darwin"),
      arch: Schema.Trimmed.check(Schema.isNonEmpty()),
    }),
    Schema.Struct({
      _tag: Schema.Literal("Windows"),
      os: Schema.Literal("windows"),
      arch: Schema.Trimmed.check(Schema.isNonEmpty()),
    }),
  ]),
  content: Schema.Unknown,
  targetPath: Schema.Trimmed.check(Schema.isNonEmpty()),
  install: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("npm-tarball") }),
    Schema.Struct({ kind: Schema.Literal("self-contained"), binPath: Schema.Trimmed.check(Schema.isNonEmpty()) }),
  ]),
});

function decodePreparedArtifact(
  value: unknown,
  identity: AgentIdentity,
  targetPlatform: AgentArtifactPlatform,
): Effect.Effect<AgentStagedArtifact, AgentInstallError> {
  return Schema.decodeUnknownEffect(AgentStagedArtifactShape)(value).pipe(
    Effect.mapError(
      (cause) =>
        new AgentInstallError({
          reason: "artifact-invalid",
          phase: "installer",
          identity,
          message: String(cause),
        }),
    ),
    Effect.flatMap((decoded) => {
      if (!isRegisteredSandboxContent(decoded.content) || decoded.content.kind !== "file") {
        return Effect.fail(
          new AgentInstallError({
            reason: "artifact-invalid",
            phase: "installer",
            identity,
            message: `staged artifact is missing digest (agent=${identity.agent}).`,
          }),
        );
      }
      if (platformKey(decoded.platform) !== platformKey(targetPlatform)) {
        return Effect.fail(
          new AgentInstallError({
            reason: "artifact-invalid",
            phase: "installer",
            identity,
            message: `Prepared artifact platform ${platformKey(decoded.platform)} does not match requested platform ${platformKey(targetPlatform)}.`,
          }),
        );
      }
      return Effect.succeed({
        platform: decoded.platform,
        content: decoded.content,
        targetPath: decoded.targetPath,
        install: decoded.install,
      });
    }),
  );
}

/** 拒绝无精确版本的身份;`latest` / 空串启动期报错。 */
export function assertStableAgentIdentity(identity: AgentIdentity): void {
  // Author modules are plain JavaScript at runtime: check every required field's type
  // before reading it, and name all missing fields at once instead of failing on `.trim`.
  const declared: unknown = identity;
  if (declared === null || typeof declared !== "object") {
    throw new TypeError(`Agent install identity must be an object with agent, version and revision.`);
  }
  const fields = declared as Readonly<Record<"agent" | "version" | "revision", unknown>>;
  const missing = (["agent", "version", "revision"] as const).filter(
    (field) => typeof fields[field] !== "string" || !(fields[field] as string).trim(),
  );
  const agentLabel = typeof fields.agent === "string" && fields.agent.trim() ? ` (agent=${fields.agent})` : "";
  if (missing.length > 0) {
    throw new TypeError(
      `Agent install identity is missing ${missing.map((field) => `identity.${field}`).join(", ")}${agentLabel}; each must be a non-empty string.`,
    );
  }
  const version = identity.version.trim();
  if (version.toLowerCase() === "latest" || version.includes("*")) {
    throw new TypeError(
      `Agent install identity.version must be an exact pin, not "${identity.version}"${agentLabel}. Unpinned installs cannot participate in carry.`,
    );
  }
}

/** identity (+ 可选制品 digest/platform) → 指纹 / configHash 输入投影。 */
// Identity/canonical boundary: artifact keys participate in installation fingerprints only when supplied.
export function agentInstallIdentityInput(
  identity: AgentIdentity,
  artifact?: Pick<AgentStagedArtifact, "content" | "platform">,
): {
  agent: string;
  version: string;
  revision: string;
  artifactDigest?: string;
  artifactPlatform?: string;
} {
  assertStableAgentIdentity(identity);
  return {
    agent: identity.agent,
    version: identity.version,
    revision: identity.revision,
    ...(artifact
      ? {
          artifactDigest: artifact.content.digest,
          artifactPlatform: platformKey(artifact.platform),
        }
      : {}),
  };
}

export function platformKey(platform: AgentArtifactPlatform): string {
  return platform.os === "linux" && platform.libc !== undefined
    ? `${platform.os}-${platform.arch}-${platform.libc}`
    : `${platform.os}-${platform.arch}`;
}

export function artifactCacheKey(identity: AgentIdentity, platform: AgentArtifactPlatform): string {
  return JSON.stringify([identity.agent, identity.version, identity.revision, platformKey(platform)]);
}

/**
 * 从主 Sandbox 探测 staged payload 的**目标**平台。
 *
 * 制品要装进沙箱,不是装进宿主:cache key 与下载内容都必须按沙箱的 os / arch / libc 取。
 * 宿主 macOS-arm64 起一个 linux-x64 容器是常态,拿宿主平台去 prepare 会准备出跑不了的二进制。
 */
export async function detectSandboxPlatform(sandbox: SandboxOperations): Promise<AgentArtifactPlatform> {
  const probe = await sandbox.runShell(
    [
      "printf '%s\\n' \"$(uname -s)\"",
      "printf '%s\\n' \"$(uname -m)\"",
      // musl 的 ldd 把版本写在 stderr;两条流都看,认不出就留空,由调用方决定要不要 libc。
      "if command -v ldd >/dev/null 2>&1; then ldd --version 2>&1 | head -1; else printf '\\n'; fi",
    ].join("\n"),
    { allowNonZero: true },
  );
  if (probe.exitCode !== 0) {
    throw new Error(
      `Could not detect the target platform from the main Sandbox (uname / ldd): ${(probe.stdout + probe.stderr).trim().slice(0, 200)}`,
    );
  }
  const [unameS = "", unameM = "", ldd = ""] = probe.stdout.split("\n").map((line) => line.trim());
  const os = unameS.toLowerCase();
  function targetArchitecture(): string {
    if (unameM === "x86_64" || unameM === "amd64") return "x64";
    if (unameM === "aarch64" || unameM === "arm64") return "arm64";
    return unameM;
  }
  const arch = targetArchitecture();
  if (!os || !arch) {
    throw new Error(
      `Could not detect the target platform from the main Sandbox (uname / ldd): ${probe.stdout.trim().slice(0, 200)}`,
    );
  }
  if (os === "linux") return { _tag: "Linux", os: "linux", arch, libc: /musl/i.test(ldd) ? "musl" : "gnu" };
  if (os === "darwin") return { _tag: "Darwin", os: "darwin", arch };
  if (os === "windows" || os.startsWith("mingw") || os.startsWith("msys")) {
    return { _tag: "Windows", os: "windows", arch };
  }
  throw new Error(
    `Could not detect the target platform from the main Sandbox (uname / ldd): ${probe.stdout.trim().slice(0, 200)}`,
  );
}

/** 默认宿主 cache 根:`~/.cache/niceeval/agent-artifacts`。 */
export function defaultArtifactCacheDir(): string {
  return join(homedir(), ".cache", "niceeval", "agent-artifacts");
}

/**
 * Run 级 staged payload single-flight / cache。
 * 多个 attempt 共享同一 coordinator 实例;prepare 时间经 timing hook 记 `agent.artifact.prepare`。
 * coordinator 不 fork detached fiber:每个 Deferred 只从同步登记存活到同一终局 Exit 发布并清理。
 */
export class ArtifactPrepareCoordinator {
  private readonly cache = new Map<string, AgentStagedArtifact>();
  private readonly inflight = new Map<string, Deferred.Deferred<AgentStagedArtifact, AgentInstallError>>();
  private readonly timing: ArtifactPrepareTimingHook | undefined;

  constructor(timing?: ArtifactPrepareTimingHook) {
    this.timing = timing;
  }

  /** 已缓存的制品;没有则 undefined。 */
  peek(identity: AgentIdentity, platform: AgentArtifactPlatform): Effect.Effect<AgentStagedArtifact | undefined> {
    const key = artifactCacheKey(identity, platform);
    return Effect.sync(() => this.cache.get(key));
  }

  prepare(
    installer: Extract<AgentInstaller, { installMode: "staged" }>,
    platform: AgentArtifactPlatform,
    signal: AbortSignal,
  ): Effect.Effect<AgentStagedArtifact, AgentInstallError> {
    const key = artifactCacheKey(installer.identity, platform);
    const coordinator = this;
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const fresh = yield* Deferred.make<AgentStagedArtifact, AgentInstallError>();
        // Map 的读写只在同步 Effect 中做:同 key 的并发 fiber 只会选出一个 leader。
        const flight = yield* Effect.sync(() => {
          const cached = coordinator.cache.get(key);
          if (cached !== undefined) return { _tag: "Cached" as const, artifact: cached };

          const pending = coordinator.inflight.get(key);
          if (pending !== undefined) return { _tag: "Follower" as const, deferred: pending };

          coordinator.inflight.set(key, fresh);
          return { _tag: "Leader" as const, deferred: fresh };
        });

        if (flight._tag === "Cached") return flight.artifact;
        if (flight._tag === "Follower") return yield* restore(Deferred.await(flight.deferred));

        // 从登记到完成/清理都处在 mask 内。restore 的 typed failure / defect / interruption
        // 都先保留为 Exit，再发布给所有 follower，避免 leader 中断留下永远未完成的 Deferred。
        const exit = yield* Effect.exit(
          restore(Effect.suspend(() => coordinator.prepareArtifact(installer, platform, signal, key))),
        );
        yield* Deferred.done(flight.deferred, exit);
        yield* Effect.sync(() => {
          if (Exit.isSuccess(exit)) coordinator.cache.set(key, exit.value);
          if (coordinator.inflight.get(key) === flight.deferred) coordinator.inflight.delete(key);
        });
        return yield* Deferred.await(flight.deferred);
      }),
    );
  }

  private prepareArtifact(
    installer: Extract<AgentInstaller, { installMode: "staged" }>,
    platform: AgentArtifactPlatform,
    signal: AbortSignal,
    cacheKey: string,
  ): Effect.Effect<AgentStagedArtifact, AgentInstallError> {
    const prepared = Effect.tryPromise({
      // Node 24 的 AbortSignal.any 保留数组中第一个已中断 signal 的 reason。
      // 调用方 signal 排在前面，Effect runtime signal 则确保 fiber interruption 能取消 SDK Promise。
      try: (runtimeSignal) =>
        Promise.resolve(
          installer.prepareArtifact({
            targetPlatform: platform,
            signal: AbortSignal.any([signal, runtimeSignal]),
          }),
        ),
      catch: (cause) =>
        new AgentInstallError({
          reason: "artifact-prepare-failed",
          phase: "installer",
          identity: installer.identity,
          message: formatInstallError({
            identity: installer.identity,
            phase: "installer",
            result: { detail: errorMessage(cause) },
          }),
        }),
    }).pipe(
      Effect.flatMap((artifact) => decodePreparedArtifact(artifact, installer.identity, platform)),
      Effect.flatMap((artifact) =>
        Effect.tryPromise({
          try: (runtimeSignal) =>
            prepareRegisteredSandboxContentFile(
              artifact.content,
              defaultArtifactCacheDir(),
              AbortSignal.any([signal, runtimeSignal]),
            ).then(() => artifact),
          catch: (cause) =>
            new AgentInstallError({
              reason: "artifact-invalid",
              phase: "installer",
              identity: installer.identity,
              message: errorMessage(cause),
            }),
        }),
      ),
    );
    return this.timing === undefined
      ? prepared
      : this.timing.activity(
          AGENT_ARTIFACT_PREPARE_ACTIVITY,
          { identity: installer.identity, platform, cacheKey },
          prepared,
        );
  }
}

function formatInstallError(opts: {
  identity: AgentIdentity;
  phase: "probe" | "install" | "recheck" | "verify-only" | "installer";
  result?: { detail?: string };
}): string {
  function installationNextStep(): string {
    if (opts.phase === "verify-only")
      return "Preinstall a matching Agent, or switch to a staged / sandbox-network provisioner.";
    if (opts.phase === "installer")
      return "Use a prebuilt environment with this exact Agent identity, or install it explicitly in the Experiment layer with installTool().";
    return "Fix the install prefix, PATH, and exact version, then rerun; do not hand a broken environment to the task.";
  }
  return `Agent Install failed (agent=${opts.identity.agent}, phase=${opts.phase}): expected ${opts.identity.version}, actual ${"(none)"}. ${opts.result?.detail ?? ""}
Next: ${installationNextStep()}`;
}

/**
 * Runner 唯一调用的 Install 循环。Adapter 只声明 probe，不能在 setup 内自行绕过。
 * 不改题面网络、不按 template 名短路、三种模式失败后不静默降级。
 */
export function runAgentInstall(
  installs: readonly AgentInstall[],
  installers: readonly AgentInstaller[],
  sandbox: SandboxOperations & Pick<Sandbox, "sandboxId">,
  context: AgentInstallContext,
): Effect.Effect<readonly AgentInstallResult[], AgentInstallError> {
  const target = createSandboxCommandTarget(sandbox);
  return Effect.gen(function* () {
    const results: AgentInstallResult[] = [];
    for (const install of installs) {
      yield* Effect.try({
        try: () => assertStableAgentIdentity(install.identity),
        catch: (cause) =>
          new AgentInstallError({
            reason: "probe-failed",
            phase: "probe",
            identity: install.identity,
            message: errorMessage(cause),
          }),
      });
      if (install.progress?.checking !== undefined) {
        context.progress({ message: install.progress.checking });
      }
      const probe = yield* probeMatches(install, target, context, "probe");
      if (probe.hit) {
        reportInstallFact(install, context, { outcome: "hit", identity: install.identity });
        results.push({ outcome: "hit", identity: install.identity });
        continue;
      }
      const probeDetail = `probe miss: ${probe.reason}`;
      context.progress({ message: probeDetail });
      const installer = installers.find((candidate) => sameIdentity(candidate.identity, install.identity));
      if (installer === undefined) {
        return yield* new AgentInstallError({
          reason: "installer-missing",
          phase: "installer",
          identity: install.identity,
          message: formatInstallError({ identity: install.identity, phase: "installer" }),
        });
      }
      if (installer.installMode === "verify-only") {
        return yield* new AgentInstallError({
          reason: "verify-only",
          phase: "installer",
          identity: install.identity,
          message: formatInstallError({ identity: install.identity, phase: "verify-only" }),
        });
      }
      const platform = context.targetPlatform;
      if (installer.platforms !== undefined && !installer.platforms.includes(platformKey(platform))) {
        return yield* new AgentInstallError({
          reason: "platform-unsupported",
          phase: "installer",
          identity: install.identity,
          message: `Agent installer for ${install.identity.agent}@${install.identity.version} does not support ${platformKey(platform)}.`,
        });
      }
      let repairFailure: string | undefined;
      if (installer.repair !== undefined) {
        if (context.signal.aborted) return yield* Effect.interrupt;
        context.progress({ message: [installer.progress?.repairing, probeDetail].filter(Boolean).join("; ") });
        const repaired = yield* Effect.result(
          Effect.tryPromise({
            try: (signal) =>
              Promise.resolve(
                installer.repair!(target, {
                  identity: install.identity,
                  targetPlatform: platform,
                  signal: AbortSignal.any([context.signal, signal]),
                  progress: context.progress,
                }),
              ),
            catch: (cause) => failureReason(cause, context.redactReason),
          }),
        );
        if (context.signal.aborted) return yield* Effect.interrupt;
        if (Result.isSuccess(repaired)) {
          const recheck = yield* probeMatches(install, target, context, "recheck");
          if (recheck.hit) {
            reportInstallFact(
              install,
              context,
              { outcome: "repaired", identity: install.identity, probeMissReason: probe.reason },
              probeDetail,
            );
            results.push({
              outcome: "repaired",
              identity: install.identity,
              installMode: installer.installMode,
              targetPlatform: platform,
            });
            continue;
          }
          repairFailure = recheck.reason;
        } else {
          repairFailure = repaired.failure || "repair stopped without a reason";
        }
      }
      // The install is still running here: the repair outcome is an intermediate fact, not the
      // final result. A repair that stopped on the same miss the probe already named adds nothing.
      const detail = [
        probeDetail,
        repairFailure === undefined || repairFailure === probe.reason
          ? undefined
          : `in-place repair unavailable: ${repairFailure}`,
      ]
        .filter(Boolean)
        .join("; ");
      context.progress({ message: [installer.progress?.installing, detail].filter(Boolean).join("; ") });
      if (installer.installMode === "staged") {
        const coordinator = yield* Option.match(context.coordinator, {
          onNone: () =>
            Effect.fail(
              new AgentInstallError({
                reason: "coordinator-missing",
                phase: "installer",
                identity: install.identity,
                message: `Run-level ArtifactPrepareCoordinator is required for ${install.identity.agent}.`,
              }),
            ),
          onSome: Effect.succeed,
        });
        const artifact = yield* coordinator.prepare(installer, platform, context.signal);
        yield* runInstaller(installer, () =>
          installer.install(target, {
            identity: install.identity,
            targetPlatform: platform,
            artifact,
            signal: context.signal,
            progress: context.progress,
          }),
        );
        if (install.progress?.checking !== undefined) {
          context.progress({ message: install.progress.checking });
        }
        if (!(yield* probeMatches(install, target, context, "recheck")).hit) {
          return yield* recheckMissed(install.identity);
        }
        results.push({
          outcome: "installed",
          identity: install.identity,
          installMode: "staged",
          targetPlatform: platform,
          artifact,
        });
      } else {
        yield* runInstaller(installer, () =>
          installer.install(target, {
            identity: install.identity,
            targetPlatform: platform,
            signal: context.signal,
            progress: context.progress,
          }),
        );
        if (install.progress?.checking !== undefined) {
          context.progress({ message: install.progress.checking });
        }
        if (!(yield* probeMatches(install, target, context, "recheck")).hit) {
          return yield* recheckMissed(install.identity);
        }
        results.push({
          outcome: "installed",
          identity: install.identity,
          installMode: "sandbox-network",
          targetPlatform: platform,
        });
      }
      reportInstallFact(
        install,
        context,
        {
          outcome: "installed",
          identity: install.identity,
          probeMissReason: probe.reason,
          ...(repairFailure === undefined ? {} : { repairFailureReason: repairFailure }),
        },
        detail,
      );
    }
    return results;
  });
}

function sameIdentity(a: AgentIdentity, b: AgentIdentity): boolean {
  return a.agent === b.agent && a.version === b.version && a.revision === b.revision;
}

function boundedReason(text: string, redact?: (text: string) => string): string {
  const cleaned = stripVTControlCharacters(redact?.(text) ?? text).replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu,
    "",
  );
  return Array.from(
    (redact?.(cleaned) ?? cleaned)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? "",
  )
    .slice(0, 200)
    .join("");
}

function reportInstallFact(
  install: AgentInstall,
  context: AgentInstallContext,
  fact: AgentInstallFact,
  detail?: string,
): void {
  const { agent, version, revision } = fact.identity;
  context.recordFact?.({ ...fact, identity: { agent, version, revision } });
  context.progress({
    message: [install.progress?.ready, `agent.install ${fact.outcome}`, detail].filter(Boolean).join("; "),
  });
}

function probeMatches(
  install: AgentInstall,
  sandbox: SandboxCommandTarget,
  context: AgentInstallContext,
  phase: "probe" | "recheck",
): Effect.Effect<{ readonly hit: true } | { readonly hit: false; readonly reason: string }, AgentInstallError> {
  return Effect.tryPromise({
    try: () =>
      Promise.resolve(
        install.probe(sandbox, {
          phase: "before",
          owner: { kind: "experiment", id: `agent.install/${install.identity.agent}` },
          attempt: { id: "agent.install", index: 0 },
          signal: context.signal,
          credentials: createNiceEvalCredentials(),
          progress: context.progress,
          diagnostic: () => {},
          onCleanup: () => {},

          evalGroup: undefined,
        } satisfies SandboxCommandContext),
      ).then(() => ({ hit: true as const })),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      cause instanceof SandboxCommandExitError
        ? Effect.succeed({
            hit: false as const,
            reason:
              boundedReason(cause.result.stderr, context.redactReason) ||
              `probe exited ${cause.result.exitCode} without a reason`,
          })
        : Effect.fail(
            new AgentInstallError({
              reason: "probe-failed",
              phase,
              identity: install.identity,
              message: `${formatInstallError({ identity: install.identity, phase })}: ${errorMessage(cause)}`,
            }),
          ),
    ),
  );
}

function runInstaller(
  installer: Exclude<AgentInstaller, { installMode: "verify-only" }>,
  install: () => void | Promise<void>,
): Effect.Effect<void, AgentInstallError> {
  return Effect.tryPromise({
    try: () => Promise.resolve(install()),
    catch: (cause) =>
      new AgentInstallError({
        reason: "install-failed",
        phase: "install",
        identity: installer.identity,
        message: formatInstallError({
          identity: installer.identity,
          phase: "install",
          result: { detail: errorMessage(cause) },
        }),
      }),
  });
}

function recheckMissed(identity: AgentIdentity): AgentInstallError {
  return new AgentInstallError({
    reason: "recheck-missed",
    phase: "recheck",
    identity,
    message: formatInstallError({ identity, phase: "recheck" }),
  });
}

/** Bounded one-line reason; a command exit contributes its stderr tail, like a probe miss. */
function failureReason(cause: unknown, redact: AgentInstallContext["redactReason"]): string {
  if (cause instanceof SandboxCommandExitError) {
    return boundedReason(cause.result.stderr, redact) || `exited ${cause.result.exitCode} without a reason`;
  }
  return boundedReason(errorMessage(cause), redact);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Compatibility name for AgentInstallContext.
 * @deprecated Use AgentInstallContext.
 */
export type AgentEnsureContext = AgentInstallContext;
/** Compatibility name for AgentInstallResult.
 * @deprecated Use AgentInstallResult.
 */
export type AgentEnsureResult = AgentInstallResult;
/** Compatibility name for AgentInstallFailureReason.
 * @deprecated Use AgentInstallFailureReason.
 */
export type AgentEnsureFailureReason = AgentInstallFailureReason;
/** Compatibility name for AgentInstallError.
 * @deprecated Use AgentInstallError.
 */
export { AgentInstallError as AgentEnsureError };
