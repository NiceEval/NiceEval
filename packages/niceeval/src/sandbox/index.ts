// niceeval/sandbox 公开导出:「在哪里跑」相关的类型 + 工厂 + 扩展点。
// 具体 provider 实现类(DockerSandbox / E2BSandbox)是内部实现细节,不在此导出——
// 需要自定义 provider 时用 defineSandbox(),不需要直接 new 内置实现类。

export { defineSandbox } from "../define.ts";
export {
  decodeDockerCacheInventoryDocument,
  decodeDockerCacheGcPreviewDocument,
  decodeDockerCacheGcOutcomeDocument,
  type DockerCacheInventoryDocument,
  type DockerCacheGcPreviewDocument,
  type DockerCacheGcOutcomeDocument,
} from "../docker/cache-protocol.ts";
export {
  CustomSandboxMaterializationError,
  sandboxLayer,
  dockerSandbox,
  dockerComposeSandbox,
  e2bSandbox,
  defineSandboxCase,
} from "./layer.ts";
export { openSandbox } from "./opensandbox.ts";
export { instaboxSandbox, INSTABOX_MACHINE_SPECS } from "./instabox.ts";
export type {
  InstaboxSandboxOptions,
  InstaboxMachineSpec,
  InstaboxOfficialTemplateId,
  InstaboxTemplateId,
} from "./instabox.ts";
export type { OpenSandboxOptions } from "./opensandbox.ts";
export { command, shell, defineSandboxCommand } from "./commands.ts";
export { shellQuote } from "./shell.ts";
export {
  actionRef,
  changeFrequency,
  defineSandboxAction,
  gitCheckout,
  sandboxStep,
  sandboxState,
  SandboxActionDefinitionError,
  uploadDirectory,
  uploadFile,
  writeBytes,
  writeText,
} from "./action.ts";
export { checkout, installTool } from "./prepare-commands.ts";
export {
  commonCliTools,
  commonCliToolsLayer,
  codexCli,
  codexCliLayer,
  nodeRuntime,
  nodeRuntimeLayer,
  workspaceInstructions,
  checkEndpointReachable,
  EndpointReachabilityError,
  type PresetActionOptions,
  type CommonCliTool,
  type CommonCliToolsOptions,
  type CodexCliInstallOptions,
  type NodeRuntimeInstallOptions,
  type WorkspaceInstructionsMode,
  type WorkspaceInstructionsOptions,
  type CheckEndpointReachableOptions,
  type EndpointReachabilityResult,
  type EndpointReachabilityFailureReason,
} from "./presets.ts";
/** Official pinned CLI versions and baseline agent version map shared by Sandbox presets and recipes. */
export {
  DEFAULT_CODEX_CLI_VERSION,
  DEFAULT_CLAUDE_CODE_CLI_VERSION,
  DEFAULT_AMP_CLI_VERSION,
  AGENT_BASELINE_VERSION,
  type CodingAgentBaseline,
} from "../agents/coding-cli-versions.ts";
export {
  secretEnvFile,
  type SecretEnvFileOptions,
  type SecretEnvVarSource,
} from "./secret-env.ts";
export { SandboxCommandExitError } from "./operations.ts";
export { registerSandboxContent, sandboxContent } from "./content.ts";
export {
  dockerComposeBuildProvider,
  inspectComposeYaml,
} from "./compose.ts";
export { resolveFloatingImageTag } from "./identity.ts";
export { createCheckpoint, restoreCheckpoint } from "./checkpoint.ts";
export {
  NICEEVAL_BUB_DOCKER_IMAGE,
  NICEEVAL_CLAUDE_CODE_DOCKER_IMAGE,
  NICEEVAL_CODEX_DOCKER_IMAGE,
  NICEEVAL_HERMES_DOCKER_IMAGE,
  NICEEVAL_OPENCLAW_DOCKER_IMAGE,
  NICEEVAL_OPENCODE_DOCKER_IMAGE,
  NICEEVAL_OMP_DOCKER_IMAGE,
  NICEEVAL_DEEPSEEK_HARNESS_DOCKER_IMAGE,
} from "./docker-agent-image.ts";

export type {
  SandboxLayer,
  SandboxLayerKind,
  DockerImageSource,
  DockerfileSource,
  DockerSandboxSource,
  DockerSandboxOptions,
  DockerSandboxCommonOptions,
  DockerSandboxReadiness,
  DockerComposeSandboxOptions,
  DockerSandboxResources,
  DockerSandboxTmpfsOptions,
  E2BSandboxOptions,
  CustomProviderSandboxOptions,
  CustomCaseSandboxOptions,
  CustomCaseServices,
  CustomCaseMaterializedServices,
  CustomCaseMaterializeResult,
  SandboxTargetPlatform,
  SandboxLeakGate,
} from "./layer.ts";

export type {
  SandboxCommand,
  SandboxCommandContext,
  SandboxCommandTarget,
  SandboxCleanupCommand,
  SandboxCommandIdentity,
  SandboxCommandDefinition,
  SandboxCommandIdentityValue,
  SandboxCommandOptions,
  SandboxExecOptions,
  CommandActionOptions,
  CommandAfterActionOptions,
  CommandActionFactory,
  ShellActionInput,
  ShellActionOptions,
  ShellAfterActionInput,
  ShellActionFactory,
  StableSandboxCommand,
  AttemptRef,
} from "./commands.ts";

export type {
  CheckoutGitSandboxStepInput,
  ExecSandboxStepInput,
  NonEmptySandboxSteps,
  PutBytesSandboxStepInput,
  PutTextSandboxStepInput,
  SandboxAction,
  SandboxActionDefinition,
  SandboxActionFamily,
  SandboxActionFingerprintPlan,
  SandboxActionPlan,
  SandboxActionRef,
  SandboxActionState,
  SandboxState,
  SandboxActionInstanceOptions,
  SandboxAfterAction,
  SandboxAfterActionOptions,
  SandboxBeforeActionOptions,
  SandboxCapability,
  SandboxChangeFrequency,
  SandboxStep,
  SandboxStepPlan,
  SandboxTransferSource,
  TransferDirectorySandboxStepInput,
  TransferFileSandboxStepInput,
  GitCheckoutActionFactory,
  GitCheckoutActionInput,
  GitCheckoutAfterActionInput,
  UploadDirectoryActionFactory,
  UploadDirectoryActionInput,
  UploadDirectoryAfterActionInput,
  UploadFileActionFactory,
  UploadFileActionInput,
  UploadFileAfterActionInput,
  WriteBytesActionFactory,
  WriteBytesActionInput,
  WriteBytesAfterActionInput,
  WriteTextActionFactory,
  WriteTextActionInput,
  WriteTextAfterActionInput,
} from "./action.ts";

export type { CheckoutOptions, InstallToolOptions } from "./prepare-commands.ts";
export type { CustomProviderSandbox } from "./types.ts";

export type {
  RegisteredSandboxContent,
  SandboxContent,
  SandboxContentFactory,
} from "./content.ts";

export type {
  Sandbox,
  SandboxOperations,
  SandboxTransferOperations,
  BackgroundCommand,
  BackgroundCommandOperations,
  SandboxProvider,
  SandboxRuntime,
  CommandResult,
  CommandOptions,
  SuccessfulCommandResult,
} from "../types.ts";

export type {
  SandboxCaseKind,
  ServiceController,
  MaterializedSandboxCase,
  SandboxResourceGroup,
  SandboxMaterializeContext,
} from "./case-types.ts";

export type {
  BuildKey,
  CaseKey,
  BuildKeyInput,
  CaseKeyInput,
  ImageRefResolution,
  CredentialRef,
} from "./identity.ts";

export type {
  ComposeBuildCollection,
  ComposeInspection,
  ComposeServiceInspection,
  ComposeBlacklistFinding,
  ComposeOverlay,
  MaterializeComposeOpts,
} from "./compose.ts";

export type {
  SandboxBuildWork,
  SandboxBuildProvider,
  SandboxBuildRef,
  MaterializationScopeId,
  SandboxBuildLookup,
  SandboxBuildArtifactSource,
  SandboxBuildUseHandle,
  SandboxBuildExecutionContext,
  SandboxBuildPreparation,
  SandboxBuildFailure,
  PrepareSandboxBuildsOptions,
} from "./build-coordinator.ts";
