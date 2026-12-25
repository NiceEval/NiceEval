import { hostname } from "node:os";
import {
  currentProcessOwnerIdentity,
  exactProcessState,
  type ExactProcessState,
} from "../coordination/platform/node-process-identity.ts";
import type { DockerHolderIdentity } from "./docker-cache-repository.ts";

interface RecordedDockerCacheHolder {
  /** Only before-cache leases store a host; the other rows belong to this host's UserDatabase. */
  readonly holderHostId?: string;
  readonly holderPid: number;
  readonly holderBootId: string;
  readonly holderProcessStart: string;
}

export function currentDockerCacheHolder(): DockerHolderIdentity {
  const { host, bootId, pid, processStart } = currentProcessOwnerIdentity();
  return { hostId: host, bootId, pid, processStart };
}

/**
 * `unknown` is not `dead`: macOS cannot prove that another present PID is the recorded holder.
 * Only `dead` may release a protection claim or take over an interrupted deletion.
 */
export function dockerCacheHolderState(holder: RecordedDockerCacheHolder): ExactProcessState {
  return exactProcessState({
    ownerId: "docker-cache-holder",
    host: holder.holderHostId ?? hostname(),
    pid: holder.holderPid,
    bootId: holder.holderBootId,
    processStart: holder.holderProcessStart,
  });
}
