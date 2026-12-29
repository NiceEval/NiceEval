// 内置报告器:Json / JUnit / Braintrust / Remote。
// 其它第三方实验跟踪平台也走同一条 Reporter 通道。
// 终端反馈不是 Reporter——三种 --output profile 见 src/runner/feedback/。

export { Json, JUnit } from "./json.ts";
export { Braintrust, type BraintrustConfig } from "./braintrust.ts";
export { Remote, type RemoteConfig } from "./remote.ts";
export {
  REMOTE_PROJECT_NAME_HEADER,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION_HEADER,
  RemoteEvalScoreSchema,
  RemoteEvalTokensSchema,
  RemoteLiveBatchPayloadSchema,
  RemoteLiveEventSchema,
  RemoteLivePayloadSchema,
  RemoteUploadResponseSchema,
  decodeRemoteLiveEvent,
  decodeRemoteLivePayload,
  decodeRemoteUploadResponse,
  type RemoteEvalScore,
  type RemoteEvalTokens,
  type RemoteLiveBatchPayload,
  type RemoteLiveEvent,
  type RemoteLivePayload,
  type RemoteProtocolDecodeResult,
  type RemoteUploadResponse,
} from "./remote-protocol.ts";

export type { EvalResult, InvocationSummary, Reporter, ReporterEvent } from "../types.ts";
