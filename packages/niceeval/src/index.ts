// niceeval 根入口：定义 Eval 项目的 define*、作者会标注的类型、作者会抛出或捕获的错误。
// 每个符号只有一个入口。Match 与判据在 "niceeval/expect"，Agent 与 Adapter 的类型和工具在
// "niceeval/adapter"，Reporter 在 "niceeval/reporters"，Sandbox 在 "niceeval/sandbox"。

export { defineConfig, defineEval, defineEvalGroup, defineExperiment, defineScoreEval } from "./define.ts";
export { defineAdapter, defineAdapterContract } from "./adapter.ts";
export { defineModelRoles } from "./model-roles.ts";
export { defineState, type StateDefinition } from "./state/definition.ts";
export { defineUser } from "./simulated-user/definition.ts";

export { EvalFatalError, ExperimentFatalError } from "./shared/failure-class.ts";
export { MigrationRequiredError } from "./error-assistance/index.ts";

export type {
  ContinueUserOptions,
  DriveOptions,
  SendOptions,
  UserDefinition,
  UserHandle,
  UserOptions,
} from "./simulated-user/definition.ts";
export type {
  // t 与它返回的句柄
  ScoreTestContext,
  SessionHandle,
  TestContext,
  TurnHandle,
  // 发送与回答
  AnswerValue,
  InputFile,
  InputRequest,
  InputRequestFilter,
  InputResponse,
  RespondAnswer,
  // Agent 的 send() 收到与返回的值
  JsonValue,
  StreamEvent,
  ToolName,
  Turn,
  TurnInput,
  Usage,
  // 定义
  Config,
  EvalDefinition,
  EvalGroupDefinition,
  EvalInput,
  ExperimentDefinition,
  ExperimentFlags,
  ExperimentHookContext,
  ExperimentInput,
  ScoreEvalInput,
} from "./types.ts";
