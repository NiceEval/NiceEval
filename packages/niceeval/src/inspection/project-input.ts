import type { FrozenCurrentTarget, Position } from "../experiment/host/current.ts";
import type { CurrentSlotAssessment, CurrentTargetSlot, CurrentAssessmentSource } from "../runner/reuse-plan.ts";
import type { LoadedInspectionRun } from "./facts.ts";
import type { InspectionFactSource } from "./source.ts";
import type { ReadableRunResource } from "../run/storage/types.ts";

export interface CurrentResultSource extends CurrentAssessmentSource {
  readonly sourceRunId: string;
  readonly locator: string;
  readonly relation: "origin" | "reference";
  readonly action: "executed" | "regraded" | "carried" | "accepted";
}

export interface FrozenProjectInput {
  readonly cutoffIdentity: string;
  readonly target: FrozenCurrentTarget;
  readonly assessments: readonly CurrentSlotAssessment<CurrentTargetSlot, CurrentResultSource>[];
  readonly runs: readonly LoadedInspectionRun[];
  readonly resources: readonly ReadableRunResource[];
}

// Only the Host preparation edge can bind one frozen assessment to its reader.
const preparedInputs = new WeakMap<InspectionFactSource, FrozenProjectInput>();
export function bindProjectInput(source: InspectionFactSource, input: FrozenProjectInput): void {
  preparedInputs.set(source, input);
  const { target, resources } = input;
  bindDeclaredRuns(source, { positions: [...target.slots, ...target.unplanned], resources });
}
export function projectInput(source: InspectionFactSource): FrozenProjectInput | undefined {
  return preparedInputs.get(source);
}

/** Enough to choose the listed Runs: neither Sandbox planning nor Run Cores are involved. */
export interface DeclaredRunsInput {
  readonly positions: readonly Position[];
  readonly resources: readonly ReadableRunResource[];
}

const declaredRuns = new WeakMap<InspectionFactSource, DeclaredRunsInput>();
export function bindDeclaredRuns(source: InspectionFactSource, input: DeclaredRunsInput): void {
  declaredRuns.set(source, input);
}
export function declaredRunsInput(source: InspectionFactSource): DeclaredRunsInput | undefined {
  return declaredRuns.get(source);
}
