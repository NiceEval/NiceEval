// niceeval 的核心类型契约 —— 聚合 facade。
//
// 类型按域住在各自目录(改哪个域的类型去哪个文件),这里只做 re-export,
// 模块代码统一 `import type { … } from "../types.ts"`,不必记住每个类型的家:
//   · shared/types.ts   跨域原子(JsonValue / SourceLoc / Cleanup / LocalizedText)
//   · o11y/types.ts     标准事件流 / DerivedFacts / TraceSpan / Usage / ObservabilitySummary
//   · sandbox/types.ts  Sandbox 接口 / provider spec / 命令与文件 IO
//   · agents/types.ts   Agent / Adapter 契约 / 会话 / tracing 导出
//   · assertions/types.ts  历史结果读取桥、diff 类型与裁判执行身份
//   · context/types.ts  TestContext(t)与子句柄(turn / session / sandbox 视图)
//   · runner/types.ts   EvalResult / InvocationSummary / Reporter / eval・experiment・config 定义 / 调度编排
//
// 架构规矩不变:所有模块对着这里编程;agents/ 与 sandbox/ 之外不出现
// agent 名 / sandbox 名的行为分支(见 docs/architecture.md)。

export * from "./shared/types.ts";
export * from "./o11y/types.ts";
export type {
  TraceSource,
  TraceSourceDefinition,
  TraceSourceFetchInput,
  TraceSourceFetchResult,
} from "./o11y/telemetry/source.ts";
export * from "./sandbox/types.ts";
export * from "./agents/types.ts";
export * from "./assertions/types.ts";
export type {
  AssertionCheck,
  PolymorphicBooleanAssertionHandle,
  PolymorphicMeasurementAssertionHandle,
} from "./assertions/api.ts";
export * from "./context/types.ts";
export * from "./runner/types.ts";
export type {
  Adapter,
  AdapterAssertionsFactory,
  AdapterAssertionsFactoryContext,
  AdapterCleanupContext,
  AttemptCancellation,
  AttemptSignal,
  AdapterContract,
  AdapterCreateContext,
  AdapterDefinition,
  AdapterEvalDefinition,
  AdapterEvalInput,
  AdapterIdentity,
  AdapterImplementation,
  AdapterImplementationInput,
  AdapterRuntimeDefinition,
  AdapterScoreEvalInput,
  EvalContext,
  ReservedAdapterContextKey,
} from "./adapter.ts";

// 失败分类词表:两轴 FailureClass / FailureScope 与内建分类的输入形状。糖衣类与守卫
// 是运行时值,从包根(src/index.ts)直接导出,不进这个纯类型 facade。
export type {
  FailureClass,
  FailureScope,
  AttemptFailureInfo,
} from "./shared/failure-class.ts";
export type {
  ExternalCause,
  ExternalCauseFact,
  ExternalCauseLink,
  ExternalCauseScalar,
} from "./shared/external-cause.ts";
