/** Strict decoders for the JSON that the same NiceEval installation prints from `niceeval exp`. */
export { decodeDebugPlanDocument, type DebugPlanDocument } from "./host/cli/debug-protocol.ts";
export {
  decodeExpActivityEvent,
  decodeExpKeptEvent,
  decodeExpPrepareEvent,
  decodeExpProgressEvent,
  decodeExpStartEvent,
  decodeExpTerminalEvent,
  ExpDiagnosticEventSchema,
  type ExpActivityEvent,
  type ExpDiagnosticEvent,
  type ExpInvocationReceipt,
  type ExpKeptEvent,
  type ExpPrepareEvent,
  type ExpProgressEvent,
  type ExpStartEvent,
  type ExpTerminalEvent,
  type ExpTerminalSummary,
} from "./host/cli/output-protocol.ts";
export { decodeExecutionComparisons, decodeExpPlanDocument, type ExpPlanDocument } from "./host/cli/plan-protocol.ts";
export { decodeSessionListDocument, decodeSessionShowDocument } from "./host/cli/session-protocol.ts";
