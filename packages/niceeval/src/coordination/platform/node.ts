import { Effect, Layer } from "effect";
import { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";
import { enterRecordWriteFreezeNode, enterRecordWriteBatchNode } from "./node-record-admission.ts";
import { RecordCoordination, issueRecordLease, type RecordCoordinationService } from "../record-leases.ts";

const MAINTENANCE_DEADLINE_MILLISECONDS = 30_000;

function makeNodeRecordCoordination(database: ProjectStateDatabase["Service"]): RecordCoordinationService {
  const provideDatabase = <A, E, R>(effect: Effect.Effect<A, E, R | ProjectStateDatabase>) =>
    Effect.provideService(effect, ProjectStateDatabase, database) as Effect.Effect<A, E, R>;
  return {
    enterRecordMaintenance: (root) =>
      provideDatabase(
        enterRecordWriteFreezeNode({
          root,
          deadlineEpochMs: Date.now() + MAINTENANCE_DEADLINE_MILLISECONDS,
        }).pipe(Effect.as(issueRecordLease("maintenance"))),
      ),
    enterRecordWriteBatch: (request) => provideDatabase(enterRecordWriteBatchNode(request)),
  };
}

export const NodeRecordCoordinationLive = Layer.effect(
  RecordCoordination,
  Effect.map(ProjectStateDatabase, makeNodeRecordCoordination),
);
