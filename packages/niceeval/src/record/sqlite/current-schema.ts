/**
 * Exact current ProjectDatabase schema. Any schema change requires incrementing
 * RECORD_SQLITE_FORMAT. The ne19_ prefix is a fixed namespace, independent of
 * the format number.
 */
export const RECORD_SQLITE_TABLES_SQL = `
CREATE TABLE ne19_record_metadata (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  format TEXT NOT NULL,
  storage_generation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  barrier_state TEXT NOT NULL CHECK (barrier_state IN ('open','draining','portable')),
  portable_generation TEXT,
  portable_revision INTEGER CHECK (portable_revision IS NULL OR portable_revision >= 0),
  portable_gate_id TEXT,
  CHECK ((barrier_state = 'portable') = (portable_generation IS NOT NULL)),
  CHECK ((barrier_state = 'portable') = (portable_revision IS NOT NULL)),
  CHECK ((barrier_state = 'open') = (portable_gate_id IS NULL))
) STRICT;
CREATE TABLE ne19_coordination_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  operational_generation TEXT NOT NULL,
  next_writer_sequence INTEGER NOT NULL CHECK (next_writer_sequence > 0),
  writer_ticket_id TEXT,
  writer_sequence INTEGER CHECK (writer_sequence IS NULL OR writer_sequence > 0),
  writer_host TEXT,
  writer_pid INTEGER CHECK (writer_pid IS NULL OR writer_pid > 0),
  writer_boot_id TEXT,
  writer_process_start TEXT,
  writer_deadline INTEGER CHECK (writer_deadline IS NULL OR writer_deadline > 0),
  writer_enqueued_at INTEGER CHECK (writer_enqueued_at IS NULL OR writer_enqueued_at > 0),
  writer_nonce TEXT,
  writer_admitted_at INTEGER CHECK (writer_admitted_at IS NULL OR writer_admitted_at > 0),
  writer_lease_expires_at INTEGER CHECK (writer_lease_expires_at IS NULL OR writer_lease_expires_at > 0),
  barrier_id TEXT,
  barrier_nonce TEXT,
  barrier_host TEXT,
  barrier_pid INTEGER CHECK (barrier_pid IS NULL OR barrier_pid > 0),
  barrier_boot_id TEXT,
  barrier_process_start TEXT,
  CHECK ((writer_ticket_id IS NULL) = (writer_sequence IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_host IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_pid IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_boot_id IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_process_start IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_deadline IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_enqueued_at IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_nonce IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_admitted_at IS NULL)),
  CHECK ((writer_ticket_id IS NULL) = (writer_lease_expires_at IS NULL)),
  CHECK ((barrier_id IS NULL) = (barrier_nonce IS NULL)),
  CHECK ((barrier_id IS NULL) = (barrier_host IS NULL)),
  CHECK ((barrier_id IS NULL) = (barrier_pid IS NULL)),
  CHECK ((barrier_id IS NULL) = (barrier_boot_id IS NULL)),
  CHECK ((barrier_id IS NULL) = (barrier_process_start IS NULL))
) STRICT;
CREATE TABLE ne19_coordination_tickets (
  ticket_id TEXT PRIMARY KEY,
  sequence INTEGER NOT NULL UNIQUE CHECK (sequence > 0),
  host TEXT NOT NULL,
  pid INTEGER NOT NULL CHECK (pid > 0),
  boot_id TEXT NOT NULL,
  process_start TEXT NOT NULL,
  deadline INTEGER NOT NULL CHECK (deadline > 0),
  enqueued_at INTEGER NOT NULL CHECK (enqueued_at > 0)
) STRICT;
CREATE TABLE ne19_runs (
  run_id TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('executed','archive')),
  invocation_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  context_payload BLOB NOT NULL,
  started_at TEXT NOT NULL,
  initial_writer_generation TEXT,
  writer_generation TEXT,
  terminal_state TEXT CHECK (terminal_state IS NULL OR terminal_state IN ('completed','interrupted','failed')),
  completed_at TEXT,
  created_revision INTEGER NOT NULL UNIQUE CHECK (created_revision > 0),
  close_revision INTEGER UNIQUE CHECK (close_revision IS NULL OR close_revision > created_revision),
  seal_digest TEXT CHECK (seal_digest IS NULL OR length(seal_digest) = 64),
  CHECK ((terminal_state IS NULL) = (completed_at IS NULL)),
  CHECK ((terminal_state IS NULL) = (close_revision IS NULL)),
  CHECK ((terminal_state IS NULL) = (seal_digest IS NULL)),
  CHECK ((source = 'archive') = (writer_generation IS NULL)),
  CHECK ((source = 'archive') = (initial_writer_generation IS NULL)),
  CHECK (source = 'executed' OR terminal_state IS NOT NULL)
) STRICT;
CREATE TABLE ne19_planned_attempts (
  run_id TEXT NOT NULL REFERENCES ne19_runs(run_id) ON DELETE CASCADE,
  slot_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  eval_id TEXT NOT NULL,
  attempt_ordinal INTEGER NOT NULL CHECK (attempt_ordinal >= 0),
  execution_identity_digest TEXT NOT NULL CHECK (length(execution_identity_digest) = 64),
  grading_identity_digest TEXT NOT NULL CHECK (length(grading_identity_digest) = 64),
  runs_agent INTEGER NOT NULL CHECK (runs_agent IN (0,1)),
  PRIMARY KEY (run_id, slot_id),
  UNIQUE (run_id, ordinal)
) STRICT;
CREATE TABLE ne19_attempts (
  attempt_id TEXT PRIMARY KEY,
  attempt_locator TEXT NOT NULL CHECK (length(attempt_locator) = 14 AND substr(attempt_locator,1,2) = '@1'),
  run_id TEXT NOT NULL REFERENCES ne19_runs(run_id) ON DELETE CASCADE,
  slot_id TEXT NOT NULL,
  writer_generation TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('staging','sealing','published')),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('completed','errored','cancelled','interrupted')),
  closure_digest TEXT CHECK (closure_digest IS NULL OR length(closure_digest) = 64),
  published_revision INTEGER UNIQUE CHECK (published_revision IS NULL OR published_revision > 0),
  CHECK (writer_generation IS NOT NULL OR phase = 'published'),
  CHECK (phase = 'staging' OR outcome IS NOT NULL),
  CHECK (phase != 'published' OR closure_digest IS NOT NULL),
  CHECK ((phase = 'published') = (published_revision IS NOT NULL)),
  FOREIGN KEY (run_id, slot_id) REFERENCES ne19_planned_attempts(run_id, slot_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE ne19_gradings (
  attempt_id TEXT NOT NULL REFERENCES ne19_attempts(attempt_id),
  grading_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES ne19_runs(run_id) ON DELETE CASCADE,
  writer_generation TEXT,
  grading_identity_digest TEXT NOT NULL CHECK (length(grading_identity_digest) = 64),
  cause TEXT NOT NULL CHECK (cause IN ('executed','replayed','judge-only')),
  base_grading_id TEXT,
  skip_reason TEXT,
  skip_reason_truncated INTEGER NOT NULL DEFAULT 0 CHECK (skip_reason_truncated IN (0,1)),
  phase TEXT NOT NULL CHECK (phase IN ('staging','sealing','published')),
  closure_digest TEXT CHECK (closure_digest IS NULL OR length(closure_digest) = 64),
  published_revision INTEGER UNIQUE CHECK (published_revision IS NULL OR published_revision > 0),
  CHECK ((cause = 'executed') = (base_grading_id IS NULL)),
  CHECK (writer_generation IS NOT NULL OR phase = 'published'),
  CHECK (skip_reason_truncated = 0 OR skip_reason IS NOT NULL),
  CHECK (phase != 'published' OR closure_digest IS NOT NULL),
  CHECK ((phase = 'published') = (published_revision IS NOT NULL)),
  PRIMARY KEY (attempt_id, grading_id)
) STRICT;
CREATE TABLE ne19_bindings (
  run_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  grading_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('executed','regraded','carried','accepted')),
  binding_revision INTEGER NOT NULL UNIQUE CHECK (binding_revision > 0),
  PRIMARY KEY (run_id, slot_id),
  FOREIGN KEY (run_id, slot_id) REFERENCES ne19_planned_attempts(run_id, slot_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id, grading_id) REFERENCES ne19_gradings(attempt_id, grading_id)
) STRICT;
CREATE TABLE ne19_absences (
  run_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('early-exit-satisfied','budget-exhausted','stopped-by-failure','interrupted-before-publication','dispatch-failed','execution-not-requested')),
  absence_revision INTEGER NOT NULL CHECK (absence_revision > 0),
  PRIMARY KEY (run_id, slot_id),
  FOREIGN KEY (run_id, slot_id) REFERENCES ne19_planned_attempts(run_id, slot_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE ne19_attachments (
  attachment_id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('run','attempt','grading')),
  run_id TEXT NOT NULL REFERENCES ne19_runs(run_id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES ne19_attempts(attempt_id) ON DELETE CASCADE,
  grading_id TEXT,
  family TEXT NOT NULL,
  family_revision INTEGER CHECK (family_revision IS NULL OR family_revision > 0),
  logical_identity TEXT,
  canonical_payload BLOB,
  canonical_digest TEXT CHECK (canonical_digest IS NULL OR length(canonical_digest) = 64),
  logical_inventory BLOB,
  inventory_digest TEXT CHECK (inventory_digest IS NULL OR length(inventory_digest) = 64),
  CHECK ((canonical_payload IS NULL) = (canonical_digest IS NULL)),
  CHECK ((logical_inventory IS NULL) = (inventory_digest IS NULL)),
  CHECK ((owner_kind = 'run') = (attempt_id IS NULL)),
  CHECK ((owner_kind = 'grading') = (grading_id IS NOT NULL)),
  FOREIGN KEY (attempt_id, grading_id) REFERENCES ne19_gradings(attempt_id, grading_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE ne19_attachment_references (
  attachment_id TEXT NOT NULL REFERENCES ne19_attachments(attachment_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  target_owner_kind TEXT NOT NULL CHECK (target_owner_kind IN ('run','attempt','grading')),
  target_family TEXT NOT NULL,
  canonical_payload BLOB NOT NULL,
  reference_digest TEXT NOT NULL CHECK (length(reference_digest) = 64),
  PRIMARY KEY (attachment_id, ordinal)
) STRICT;
CREATE TABLE ne19_collection_items (
  attachment_id TEXT NOT NULL REFERENCES ne19_attachments(attachment_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  logical_identity TEXT NOT NULL,
  canonical_payload BLOB NOT NULL,
  canonical_digest TEXT NOT NULL CHECK (length(canonical_digest) = 64),
  PRIMARY KEY (attachment_id, ordinal),
  UNIQUE (attachment_id, logical_identity)
) STRICT;
CREATE TABLE ne19_contents (
  content_id TEXT PRIMARY KEY,
  attachment_id TEXT NOT NULL REFERENCES ne19_attachments(attachment_id) ON DELETE CASCADE,
  logical_handle TEXT NOT NULL,
  byte_length INTEGER CHECK (byte_length IS NULL OR byte_length >= 0),
  overall_digest TEXT CHECK (overall_digest IS NULL OR length(overall_digest) = 64),
  chunk_count INTEGER CHECK (chunk_count IS NULL OR chunk_count >= 0),
  CHECK ((byte_length IS NULL) = (overall_digest IS NULL) AND (overall_digest IS NULL) = (chunk_count IS NULL)),
  UNIQUE (attachment_id, logical_handle)
) STRICT;
CREATE TABLE ne19_content_chunks (
  content_id TEXT NOT NULL REFERENCES ne19_contents(content_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  bytes BLOB NOT NULL CHECK (length(bytes) <= 262144),
  chunk_digest TEXT NOT NULL CHECK (length(chunk_digest) = 64),
  PRIMARY KEY (content_id, ordinal)
) STRICT;
CREATE TABLE ne19_run_recoveries (
  run_id TEXT PRIMARY KEY REFERENCES ne19_runs(run_id) ON DELETE CASCADE,
  previous_writer_generation TEXT NOT NULL,
  recovery_writer_generation TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  evidence_identity TEXT NOT NULL,
  evidence_observed_at TEXT NOT NULL,
  recovery_revision INTEGER NOT NULL UNIQUE CHECK (recovery_revision > 0)
) STRICT;
CREATE TABLE ne19_run_tombstones (
  run_id TEXT PRIMARY KEY,
  deletion_revision INTEGER NOT NULL UNIQUE CHECK (deletion_revision > 0)
) STRICT;
CREATE TABLE ne19_run_publication_clock (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL CHECK (revision >= 0)
) STRICT;
INSERT INTO ne19_run_publication_clock(singleton,revision) VALUES (1,0);
CREATE UNIQUE INDEX ne19_attempts_published_slot ON ne19_attempts(run_id, slot_id) WHERE phase = 'published';
CREATE INDEX ne19_attempts_slot ON ne19_attempts(run_id, slot_id);
CREATE INDEX ne19_attempts_locator ON ne19_attempts(attempt_locator, run_id, attempt_id);
CREATE INDEX ne19_gradings_run ON ne19_gradings(run_id, attempt_id, grading_id);
CREATE INDEX ne19_bindings_attempt ON ne19_bindings(attempt_id, grading_id, run_id, slot_id);
CREATE INDEX ne19_runs_list ON ne19_runs(created_revision, run_id);
CREATE INDEX ne19_runs_experiment ON ne19_runs(experiment_id, created_revision, run_id);
CREATE INDEX ne19_runs_invocation ON ne19_runs(invocation_id, created_revision, run_id);
CREATE INDEX ne19_planned_attempts_position ON ne19_planned_attempts(eval_id, attempt_ordinal, run_id);
CREATE UNIQUE INDEX ne19_attachments_owner_family
  ON ne19_attachments(run_id, coalesce(attempt_id,''), coalesce(grading_id,''), family);
CREATE INDEX ne19_attachments_attempt ON ne19_attachments(attempt_id, grading_id);
CREATE INDEX ne19_references_target_family ON ne19_attachment_references(target_owner_kind, target_family);
CREATE INDEX ne19_coordination_tickets_fifo ON ne19_coordination_tickets(sequence);
CREATE TABLE ne19_invocation_sessions (
  invocation_id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('active','recovering','completed','interrupted','failed')),
  owner_id TEXT NOT NULL,
  owner_generation INTEGER NOT NULL CHECK (owner_generation > 0),
  owner_host TEXT NOT NULL,
  owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
  owner_boot_id TEXT NOT NULL,
  owner_process_start TEXT NOT NULL,
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  active_projection BLOB,
  recovering_at TEXT,
  closed_at TEXT,
  terminal_projection BLOB,
  CHECK ((state IN ('completed','interrupted','failed')) = (closed_at IS NOT NULL)),
  CHECK ((state IN ('completed','interrupted','failed')) = (terminal_projection IS NOT NULL)),
  CHECK (state IN ('active','recovering') OR active_projection IS NULL),
  CHECK ((state = 'recovering') = (recovering_at IS NOT NULL))
) STRICT;
CREATE TABLE ne19_invocation_session_experiments (
  invocation_id TEXT NOT NULL REFERENCES ne19_invocation_sessions(invocation_id) ON DELETE RESTRICT,
  experiment_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (invocation_id, experiment_id),
  UNIQUE (invocation_id, ordinal)
) STRICT;
CREATE TABLE ne19_invocation_session_queued_attempts (
  invocation_id TEXT NOT NULL REFERENCES ne19_invocation_sessions(invocation_id) ON DELETE RESTRICT,
  attempt_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  PRIMARY KEY (invocation_id, attempt_id),
  UNIQUE (invocation_id, ordinal),
  FOREIGN KEY (run_id, slot_id) REFERENCES ne19_planned_attempts(run_id, slot_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE ne19_case_locks (
  case_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  owner_generation INTEGER NOT NULL CHECK (owner_generation > 0),
  owner_host TEXT NOT NULL,
  owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
  owner_boot_id TEXT NOT NULL,
  owner_process_start TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
) STRICT;
CREATE INDEX ne19_invocation_sessions_state ON ne19_invocation_sessions(state, started_at, invocation_id);
CREATE INDEX ne19_invocation_session_experiments_invocation ON ne19_invocation_session_experiments(invocation_id, ordinal);
CREATE INDEX ne19_invocation_session_queued_attempts_run ON ne19_invocation_session_queued_attempts(run_id, slot_id);
CREATE INDEX ne19_case_locks_owner ON ne19_case_locks(owner_id, owner_generation);
CREATE TABLE ne19_teardown_obligations (
  obligation_id TEXT PRIMARY KEY,
  experiment_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
  owner_host TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  payload BLOB NOT NULL
) STRICT;
CREATE TABLE state_lease_set (
  id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  owner_token TEXT NOT NULL UNIQUE,
  owner_evidence_json TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  phase TEXT NOT NULL CHECK (phase IN ('active','recovering','free')),
  recovery_id TEXT,
  recovery_actor_json TEXT,
  after_registration_id TEXT UNIQUE,
  after_status TEXT NOT NULL CHECK (after_status IN ('not-required','pending','running','completed')),
  UNIQUE (invocation_id, experiment_id),
  CHECK ((recovery_id IS NOT NULL) = (phase = 'recovering')),
  CHECK ((recovery_actor_json IS NOT NULL) = (phase = 'recovering')),
  CHECK ((after_registration_id IS NULL) = (after_status = 'not-required')),
  CHECK (phase != 'free' OR after_status IN ('not-required','completed'))
) STRICT;
CREATE TABLE state_lease_member (
  set_id TEXT NOT NULL REFERENCES state_lease_set(id),
  key TEXT NOT NULL,
  acquired_generation INTEGER NOT NULL CHECK (acquired_generation BETWEEN 1 AND 9007199254740991),
  current_generation INTEGER NOT NULL CHECK (current_generation BETWEEN acquired_generation AND 9007199254740991),
  PRIMARY KEY (set_id, key)
) STRICT;
CREATE TABLE ne19_shared_state_generations (
  state_key TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  parent_generation INTEGER NOT NULL CHECK (parent_generation >= 0),
  lease_set_id TEXT NOT NULL REFERENCES state_lease_set(id),
  state_kind TEXT NOT NULL CHECK (state_kind IN ('active','recovering','free')),
  owner_token TEXT NOT NULL,
  owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
  owner_host TEXT NOT NULL,
  owner_process_identity TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  payload BLOB NOT NULL,
  PRIMARY KEY (state_key, generation),
  CHECK (parent_generation = generation - 1)
) STRICT;
CREATE INDEX ne19_teardown_obligations_experiment ON ne19_teardown_obligations(experiment_id, owner_pid);
CREATE INDEX ne19_shared_state_generations_head ON ne19_shared_state_generations(state_key, generation DESC);
CREATE INDEX state_lease_member_evidence ON state_lease_member(key, current_generation);
CREATE INDEX state_lease_set_experiment ON state_lease_set(experiment_id, phase, after_status);
CREATE TABLE state_run (
  run_id TEXT PRIMARY KEY REFERENCES ne19_runs(run_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE state_lineage (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  cohort TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  eval_group_id TEXT NOT NULL,
  head_id TEXT,
  UNIQUE(name,version,cohort,experiment_id,eval_group_id),
  FOREIGN KEY(id,head_id) REFERENCES state_checkpoint(lineage_id,id)
) STRICT;
CREATE TABLE state_checkpoint (
  id TEXT PRIMARY KEY,
  lineage_id TEXT NOT NULL REFERENCES state_lineage(id),
  execution_id TEXT NOT NULL,
  source_run_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND 9007199254740991),
  chunk_count INTEGER NOT NULL CHECK (chunk_count BETWEEN 0 AND 9007199254740991),
  validated INTEGER NOT NULL CHECK (validated IN (0,1)),
  ready INTEGER NOT NULL CHECK (ready IN (0,1) AND ready <= validated),
  UNIQUE(lineage_id,id),
  UNIQUE(execution_id,lineage_id)
) STRICT;
CREATE TABLE state_checkpoint_chunk (
  checkpoint_id TEXT NOT NULL REFERENCES state_checkpoint(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 9007199254740991),
  bytes BLOB NOT NULL CHECK (length(bytes) BETWEEN 1 AND 1048576),
  PRIMARY KEY(checkpoint_id,ordinal)
) STRICT;
CREATE TABLE state_execution (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES state_run(run_id) ON DELETE CASCADE,
  experiment_id TEXT NOT NULL,
  eval_group_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
  writer_generation TEXT NOT NULL,
  lease_set_id TEXT NOT NULL REFERENCES state_lease_set(id),
  UNIQUE(run_id,experiment_id,eval_group_id,generation)
) STRICT;
CREATE TABLE state_execution_binding (
  execution_id TEXT NOT NULL REFERENCES state_execution(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 9007199254740991),
  lineage_id TEXT NOT NULL REFERENCES state_lineage(id),
  predecessor_id TEXT,
  PRIMARY KEY(execution_id,ordinal),
  UNIQUE(execution_id,lineage_id),
  FOREIGN KEY(lineage_id,predecessor_id) REFERENCES state_checkpoint(lineage_id,id)
) STRICT;
CREATE TABLE state_execution_fact (
  execution_id TEXT NOT NULL REFERENCES state_execution(id) ON DELETE CASCADE,
  publication_sequence INTEGER NOT NULL CHECK (publication_sequence BETWEEN 1 AND 9007199254740991),
  writer_generation TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY(execution_id,publication_sequence)
) STRICT;
CREATE TABLE state_attempt (
  attempt_id TEXT PRIMARY KEY REFERENCES ne19_attempts(attempt_id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL REFERENCES state_execution(id) ON DELETE CASCADE,
  earlier_attempts INTEGER NOT NULL CHECK (earlier_attempts BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE INDEX state_attempt_execution ON state_attempt(execution_id);
CREATE INDEX state_checkpoint_pending ON state_checkpoint(source_run_id,ready);
`;

const refuse = (name: string, event: string, table: string, condition: string, message: string): string =>
  `CREATE TRIGGER ne19_${name} BEFORE ${event} ON ${table} WHEN ${condition} BEGIN SELECT RAISE(ABORT, '${message}'); END;`;

const runClosed = (runId: string) => `(SELECT terminal_state FROM ne19_runs WHERE run_id=${runId}) IS NOT NULL`;

/** `phases` lists the Attempt and grading phases that refuse the write. */
const ownerFrozen = (attachment: string, phases: string) =>
  `(SELECT CASE a.owner_kind
    WHEN 'run' THEN r.terminal_state IS NOT NULL
    WHEN 'attempt' THEN (SELECT phase FROM ne19_attempts WHERE attempt_id=a.attempt_id) IN (${phases})
    ELSE (SELECT phase FROM ne19_gradings WHERE attempt_id=a.attempt_id AND grading_id=a.grading_id) IN (${phases})
    END FROM ${attachment} JOIN ne19_runs r ON r.run_id=a.run_id)`;
const rowOwnerFrozen = (row: "NEW" | "OLD", phases: string) =>
  ownerFrozen(
    `(SELECT ${row}.owner_kind AS owner_kind,${row}.run_id AS run_id,${row}.attempt_id AS attempt_id,${row}.grading_id AS grading_id) a`,
    phases,
  );
const byAttachment = (id: string, phases: string) =>
  ownerFrozen(`(SELECT * FROM ne19_attachments WHERE attachment_id=${id}) a`, phases);
const byContent = (id: string, phases: string) =>
  byAttachment(`(SELECT attachment_id FROM ne19_contents WHERE content_id=${id})`, phases);

const notDeleting = (runId: string) => `NOT EXISTS (SELECT 1 FROM ne19_run_tombstones WHERE run_id=${runId})`;
const attachmentRun = (id: string) => `(SELECT run_id FROM ne19_attachments WHERE attachment_id=${id})`;
const contentRun = (id: string) => attachmentRun(`(SELECT attachment_id FROM ne19_contents WHERE content_id=${id})`);

const SEALED = "'sealing','published'";
const PUBLISHED = "'published'";
const BARRIER_CLOSED = "(SELECT barrier_state FROM ne19_record_metadata WHERE singleton=1)!='open'";

/** A frozen row is deletable only after the same transaction wrote its Run's tombstone. */
function frozenRows(
  name: string,
  table: string,
  frozen: (row: "NEW" | "OLD", phases: string) => string,
  runId: string,
): readonly string[] {
  return [
    refuse(`${name}_frozen_insert`, "INSERT", table, frozen("NEW", SEALED), "closure is immutable"),
    refuse(
      `${name}_frozen_update`,
      "UPDATE",
      table,
      `${frozen("OLD", SEALED)} OR ${frozen("NEW", SEALED)}`,
      "closure is immutable",
    ),
    refuse(
      `${name}_frozen_delete`,
      "DELETE",
      table,
      `${frozen("OLD", PUBLISHED)} AND ${notDeleting(runId)}`,
      "closure is immutable",
    ),
  ];
}

function runRows(name: string, table: string): readonly string[] {
  return [
    refuse(`${name}_closed_insert`, "INSERT", table, runClosed("NEW.run_id"), "Run is closed"),
    refuse(`${name}_immutable_update`, "UPDATE", table, "TRUE", "row is immutable"),
    refuse(`${name}_immutable_delete`, "DELETE", table, notDeleting("OLD.run_id"), "row is immutable"),
  ];
}

function phasedRows(name: string, table: string): readonly string[] {
  return [
    refuse(`${name}_closed_insert`, "INSERT", table, runClosed("NEW.run_id"), "Run is closed"),
    refuse(
      `${name}_phase_update`,
      "UPDATE",
      table,
      "OLD.phase='published' OR (OLD.phase='sealing' AND NEW.phase='staging')",
      "published rows are immutable and phases only advance",
    ),
    refuse(
      `${name}_published_delete`,
      "DELETE",
      table,
      `OLD.phase='published' AND ${notDeleting("OLD.run_id")}`,
      "published rows are immutable",
    ),
  ];
}

/** Created after archives load, because an archived Run is terminal from its first row. */
export const RECORD_SQLITE_TRIGGERS_SQL = [
  refuse(
    "coordination_ticket_barrier_insert",
    "INSERT",
    "ne19_coordination_tickets",
    BARRIER_CLOSED,
    "ProjectDatabase writer barrier is not open",
  ),
  refuse(
    "coordination_writer_barrier_update",
    "UPDATE",
    "ne19_coordination_state",
    `NEW.writer_ticket_id IS NOT NULL AND ${BARRIER_CLOSED}`,
    "ProjectDatabase writer barrier is not open",
  ),
  refuse("runs_deleted_insert", "INSERT", "ne19_runs", `NOT (${notDeleting("NEW.run_id")})`, "Run ID was deleted"),
  refuse("runs_closed_update", "UPDATE", "ne19_runs", "OLD.terminal_state IS NOT NULL", "Run is closed"),
  refuse(
    "runs_identity_update",
    "UPDATE OF run_id,source,invocation_id,experiment_id,context_payload,started_at,initial_writer_generation,created_revision",
    "ne19_runs",
    "TRUE",
    "Run identity is immutable",
  ),
  refuse("runs_delete", "DELETE", "ne19_runs", notDeleting("OLD.run_id"), "Run has no tombstone"),
  refuse("run_tombstones_update", "UPDATE", "ne19_run_tombstones", "TRUE", "tombstones are permanent"),
  refuse("run_tombstones_delete", "DELETE", "ne19_run_tombstones", "TRUE", "tombstones are permanent"),
  refuse("planned_attempts_closed_insert", "INSERT", "ne19_planned_attempts", runClosed("NEW.run_id"), "Run is closed"),
  refuse(
    "planned_attempts_immutable_update",
    "UPDATE",
    "ne19_planned_attempts",
    `${runClosed("OLD.run_id")} OR NOT (OLD.runs_agent=0 AND NEW.runs_agent=1 AND NEW.run_id=OLD.run_id
      AND NEW.slot_id=OLD.slot_id AND NEW.ordinal=OLD.ordinal AND NEW.eval_id=OLD.eval_id
      AND NEW.attempt_ordinal=OLD.attempt_ordinal
      AND NEW.execution_identity_digest=OLD.execution_identity_digest
      AND NEW.grading_identity_digest=OLD.grading_identity_digest)`,
    "row is immutable except for a started Agent",
  ),
  refuse(
    "planned_attempts_immutable_delete",
    "DELETE",
    "ne19_planned_attempts",
    notDeleting("OLD.run_id"),
    "row is immutable",
  ),
  ...runRows("bindings", "ne19_bindings"),
  ...runRows("absences", "ne19_absences"),
  refuse(
    "bindings_published_insert",
    "INSERT",
    "ne19_bindings",
    `(SELECT phase FROM ne19_attempts WHERE attempt_id=NEW.attempt_id) IS NOT 'published' OR
    (SELECT phase FROM ne19_gradings WHERE attempt_id=NEW.attempt_id AND grading_id=NEW.grading_id) IS NOT 'published'`,
    "binding target is not published",
  ),
  ...phasedRows("attempts", "ne19_attempts"),
  ...phasedRows("gradings", "ne19_gradings"),
  ...frozenRows("attachments", "ne19_attachments", rowOwnerFrozen, "OLD.run_id"),
  ...frozenRows(
    "references",
    "ne19_attachment_references",
    (row, phases) => byAttachment(`${row}.attachment_id`, phases),
    attachmentRun("OLD.attachment_id"),
  ),
  ...frozenRows(
    "items",
    "ne19_collection_items",
    (row, phases) => byAttachment(`${row}.attachment_id`, phases),
    attachmentRun("OLD.attachment_id"),
  ),
  ...frozenRows(
    "contents",
    "ne19_contents",
    (row, phases) => byAttachment(`${row}.attachment_id`, phases),
    attachmentRun("OLD.attachment_id"),
  ),
  ...frozenRows(
    "chunks",
    "ne19_content_chunks",
    (row, phases) => byContent(`${row}.content_id`, phases),
    contentRun("OLD.content_id"),
  ),
].join("\n");

export const RECORD_SQLITE_BASELINE_SQL = `${RECORD_SQLITE_TABLES_SQL}\n${RECORD_SQLITE_TRIGGERS_SQL}`;
