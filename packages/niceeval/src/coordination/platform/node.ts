import { Effect, Layer } from "effect";
import { ProjectStateDatabase } from "../../record/sqlite/project-state-database.ts";
import { enterRecordWriteBatchNode } from "./node-record-admission.ts";
import { RecordCoordination, type RecordCoordinationService } from "../record-leases.ts";

function makeNodeRecordCoordination(database: ProjectStateDatabase["Service"]): RecordCoordinationService {
  const provideDatabase = <A, E, R>(effect: Effect.Effect<A, E, R | ProjectStateDatabase>) =>
    Effect.provideService(effect, ProjectStateDatabase, database) as Effect.Effect<A, E, R>;
  return {
    enterRecordWriteBatch: (request) => provideDatabase(enterRecordWriteBatchNode(request)),
  };
}

export const NodeRecordCoordinationLive = Layer.effect(
  RecordCoordination,
  Effect.map(ProjectStateDatabase, makeNodeRecordCoordination),
);
