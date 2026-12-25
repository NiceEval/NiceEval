/**
 * Public, supported Host composition boundary for named dispatch claims.
 * It is not a generic lock API or a Record writer.
 */
export { coordinationHost } from "./runtime.ts";
export type {
  ClaimExecutionRequest,
  CoordinationHostSDK,
  ExecutionClaim,
} from "./types.ts";
