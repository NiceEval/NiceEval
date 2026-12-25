CREATE TABLE __niceeval_user_database_format (format_id TEXT PRIMARY KEY CHECK(format_id = 'niceeval-user-database/current')) STRICT;
CREATE TABLE before_cache_snapshots (
  artifact_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  execution_domain_id TEXT NOT NULL,
  before_cache_key TEXT NOT NULL,
  base_identity TEXT NOT NULL,
  declaration_json TEXT NOT NULL,
  replacement_scope TEXT NOT NULL,
  generation INTEGER UNIQUE NOT NULL CHECK(generation > 0),
  snapshot_name TEXT UNIQUE NOT NULL,
  snapshot_id TEXT,
  requested_at INTEGER,
  state TEXT NOT NULL CHECK(state IN ('preparing', 'ready', 'deleting', 'deleted')),
  lease_token TEXT,
  lease_until INTEGER,
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  UNIQUE(provider, execution_domain_id, snapshot_id),
  CHECK(
    (state = 'preparing' AND lease_token IS NOT NULL AND lease_until IS NOT NULL) OR
    (state IN ('ready', 'deleted') AND lease_token IS NULL AND lease_until IS NULL) OR
    (state = 'deleting' AND ((lease_token IS NULL AND lease_until IS NULL) OR (lease_token IS NOT NULL AND lease_until IS NOT NULL)))
  ),
  CHECK(state != 'ready' OR snapshot_id IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX before_cache_snapshots_ready_key
  ON before_cache_snapshots(provider, execution_domain_id, before_cache_key) WHERE state = 'ready';
CREATE INDEX before_cache_snapshots_lookup ON before_cache_snapshots(provider, execution_domain_id, before_cache_key, state);
CREATE INDEX before_cache_snapshots_replacement ON before_cache_snapshots(provider, execution_domain_id, replacement_scope, state);
CREATE INDEX before_cache_snapshots_cleanup ON before_cache_snapshots(provider, execution_domain_id, state, lease_until);
CREATE TABLE before_cache_snapshot_holds (
  hold_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES before_cache_snapshots(artifact_id),
  holder TEXT NOT NULL CHECK(holder IN ('run', 'sandbox')),
  sandbox_id TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  CHECK((holder = 'run' AND expires_at IS NOT NULL AND sandbox_id IS NULL) OR (holder = 'sandbox' AND expires_at IS NULL))
) STRICT;
CREATE INDEX before_cache_snapshot_holds_artifact ON before_cache_snapshot_holds(artifact_id);
CREATE TABLE durable_state_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE docker_cache_domains (
  domain_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, daemon_id TEXT NOT NULL, storage_driver TEXT NOT NULL,
  sentinel_id TEXT NOT NULL, backend_identity TEXT NOT NULL, authority_epoch TEXT NOT NULL,
  provider_family TEXT NOT NULL CHECK(provider_family = 'docker'),
  backend_kind TEXT NOT NULL CHECK(backend_kind = 'docker-images'), first_verified_at TEXT NOT NULL,
  last_verified_at TEXT NOT NULL, last_state TEXT NOT NULL CHECK(last_state = 'verified-managed')
) STRICT;
CREATE TABLE docker_cache_metadata (
  domain_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(domain_id, key)
) STRICT;
CREATE TABLE docker_task_build_entries (
  domain_id TEXT NOT NULL REFERENCES docker_cache_domains(domain_id), build_key TEXT NOT NULL, tag TEXT NOT NULL,
  image_id TEXT NOT NULL, created_at TEXT NOT NULL, last_successful_use_at TEXT, protected_until TEXT NOT NULL,
  manifest_digest TEXT NOT NULL, generation INTEGER NOT NULL, operation_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('indexed','deleting','tombstoned','unverified')),
  PRIMARY KEY(domain_id, build_key)
) STRICT;
CREATE TABLE docker_task_build_leases (
  domain_id TEXT NOT NULL, lease_id TEXT NOT NULL, build_key TEXT NOT NULL, holder_pid INTEGER NOT NULL,
  holder_boot_id TEXT NOT NULL, holder_process_start TEXT NOT NULL, generation INTEGER NOT NULL,
  created_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, PRIMARY KEY(domain_id, lease_id),
  FOREIGN KEY(domain_id, build_key) REFERENCES docker_task_build_entries(domain_id, build_key)
) STRICT;
CREATE TABLE docker_task_build_roots (
  domain_id TEXT NOT NULL, root_id TEXT NOT NULL, build_key TEXT NOT NULL, generation INTEGER NOT NULL,
  holder_boot_id TEXT NOT NULL, holder_pid INTEGER NOT NULL, holder_process_start TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('prepared','active')), created_at TEXT NOT NULL, PRIMARY KEY(domain_id, root_id),
  FOREIGN KEY(domain_id, build_key) REFERENCES docker_task_build_entries(domain_id, build_key)
) STRICT;
CREATE TABLE docker_cache_gc_plans (
  domain_id TEXT NOT NULL REFERENCES docker_cache_domains(domain_id), plan_id TEXT NOT NULL, created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL, outcome TEXT, PRIMARY KEY(domain_id, plan_id)
) STRICT;
CREATE TABLE docker_image_gc_locks (
  domain_id TEXT NOT NULL REFERENCES docker_cache_domains(domain_id), image_id TEXT NOT NULL,
  cache_kind TEXT NOT NULL CHECK(cache_kind IN ('task-build','sandbox-before-cache')), plan_id TEXT NOT NULL,
  entry_id TEXT NOT NULL, entry_generation INTEGER NOT NULL, holder_pid INTEGER NOT NULL,
  holder_boot_id TEXT NOT NULL, holder_process_start TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(domain_id, image_id)
) STRICT;
CREATE TABLE docker_before_cache_entries (
  domain_id TEXT NOT NULL REFERENCES docker_cache_domains(domain_id), entry_id TEXT NOT NULL, before_cache_key TEXT NOT NULL,
  base_identity TEXT NOT NULL, image_id TEXT, declaration_json TEXT NOT NULL, metadata_digest TEXT NOT NULL,
  declaration_digest TEXT NOT NULL, cache_format TEXT NOT NULL,
  dependency TEXT NOT NULL CHECK(dependency = 'parent-backed'), change_frequency REAL NOT NULL, generation INTEGER NOT NULL,
  operation_id TEXT NOT NULL, created_at TEXT NOT NULL, last_successful_use_at TEXT, protected_until TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('reserved','building','published','indexed','invalidated','deleting','tombstoned','unverified')),
  PRIMARY KEY(domain_id, entry_id), UNIQUE(domain_id, before_cache_key, generation)
) STRICT;
CREATE UNIQUE INDEX docker_before_cache_generation ON docker_before_cache_entries(generation);
CREATE UNIQUE INDEX docker_before_cache_writer ON docker_before_cache_entries(domain_id, before_cache_key)
  WHERE state IN ('reserved','building','published','deleting');
CREATE TABLE docker_before_cache_index (
  domain_id TEXT NOT NULL, before_cache_key TEXT NOT NULL, entry_id TEXT NOT NULL,
  PRIMARY KEY(domain_id, before_cache_key), UNIQUE(domain_id, entry_id),
  FOREIGN KEY(domain_id, entry_id) REFERENCES docker_before_cache_entries(domain_id, entry_id)
) STRICT;
CREATE TABLE docker_before_cache_generation_fences (
  domain_id TEXT NOT NULL REFERENCES docker_cache_domains(domain_id), before_cache_key TEXT NOT NULL,
  next_generation INTEGER NOT NULL, PRIMARY KEY(domain_id, before_cache_key)
) STRICT;
CREATE TABLE docker_before_cache_replacement_scopes (
  domain_id TEXT NOT NULL, entry_id TEXT NOT NULL, replacement_scope TEXT NOT NULL, PRIMARY KEY(domain_id, entry_id),
  FOREIGN KEY(domain_id, entry_id) REFERENCES docker_before_cache_entries(domain_id, entry_id)
) STRICT;
CREATE INDEX docker_before_cache_replacement_scope ON docker_before_cache_replacement_scopes(domain_id, replacement_scope);
CREATE TABLE docker_before_cache_replacement_heads (
  domain_id TEXT NOT NULL, replacement_scope TEXT NOT NULL, entry_id TEXT NOT NULL,
  PRIMARY KEY(domain_id, replacement_scope),
  FOREIGN KEY(domain_id, entry_id) REFERENCES docker_before_cache_entries(domain_id, entry_id)
) STRICT;
CREATE TABLE docker_before_cache_leases (
  domain_id TEXT NOT NULL, lease_id TEXT NOT NULL, entry_id TEXT NOT NULL, before_cache_key TEXT NOT NULL,
  generation INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('build','read','handoff')), operation_id TEXT NOT NULL,
  holder_host_id TEXT NOT NULL, holder_boot_id TEXT NOT NULL, holder_pid INTEGER NOT NULL,
  holder_process_start TEXT NOT NULL, heartbeat_sequence INTEGER NOT NULL, heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','released','expired-unverified','ended')),
  PRIMARY KEY(domain_id, lease_id), FOREIGN KEY(domain_id, entry_id) REFERENCES docker_before_cache_entries(domain_id, entry_id)
) STRICT;
CREATE TABLE docker_before_cache_holds (
  domain_id TEXT NOT NULL, hold_id TEXT NOT NULL, entry_id TEXT NOT NULL, before_cache_key TEXT NOT NULL,
  generation INTEGER NOT NULL, sandbox_id TEXT NOT NULL, sandbox_resource_identity TEXT NOT NULL,
  operation_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','active','releasing')),
  created_at TEXT NOT NULL, PRIMARY KEY(domain_id, hold_id),
  FOREIGN KEY(domain_id, entry_id) REFERENCES docker_before_cache_entries(domain_id, entry_id)
) STRICT;
CREATE TRIGGER docker_before_cache_exact_base_insert BEFORE INSERT ON docker_before_cache_entries
WHEN length(NEW.base_identity) != 71 OR substr(NEW.base_identity, 1, 7) != 'sha256:' OR substr(NEW.base_identity, 8) GLOB '*[^0-9a-f]*'
BEGIN SELECT RAISE(ABORT, 'before-cache exact Base identity is required'); END;
CREATE TRIGGER docker_before_cache_exact_base_update BEFORE UPDATE OF base_identity ON docker_before_cache_entries
WHEN length(NEW.base_identity) != 71 OR substr(NEW.base_identity, 1, 7) != 'sha256:' OR substr(NEW.base_identity, 8) GLOB '*[^0-9a-f]*'
BEGIN SELECT RAISE(ABORT, 'before-cache exact Base identity is required'); END;
CREATE TABLE incus_allocation_intents (allocation_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK (generation >= 1), state TEXT NOT NULL CHECK (state IN ('reserved','creating','ready','handed-off','destroy-requested','destroyed','lost')), execution_domain_id TEXT NOT NULL, project TEXT NOT NULL, payload TEXT NOT NULL) STRICT;
CREATE TABLE incus_artifact_intents (artifact_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK (generation >= 1), state TEXT NOT NULL CHECK (state IN ('reserved','preparing','publishing','committed','invalid','quarantined','retiring','released')), execution_domain_id TEXT NOT NULL, project TEXT NOT NULL, before_cache_key TEXT NOT NULL, manifest_digest TEXT NOT NULL, payload TEXT NOT NULL) STRICT;
CREATE TABLE incus_admission_leases (lock_id TEXT PRIMARY KEY, fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1), owner_host TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_started_at TEXT NOT NULL, acquired_at TEXT NOT NULL) STRICT;
CREATE TABLE incus_artifact_replacement_heads (replacement_scope_digest TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK (generation >= 1)) STRICT;
CREATE TABLE incus_artifact_consumer_holds (hold_id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK (generation >= 1), owner_host TEXT NOT NULL, owner_pid INTEGER NOT NULL, owner_started_at TEXT NOT NULL, acquired_at TEXT NOT NULL) STRICT;
CREATE TABLE incus_artifact_release_receipts (artifact_id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK (generation >= 1), instance_absent INTEGER NOT NULL CHECK (instance_absent IN (0,1)), custom_storage_volume_absent INTEGER NOT NULL CHECK (custom_storage_volume_absent IN (0,1)), updated_at TEXT NOT NULL) STRICT;
CREATE TABLE incus_artifact_gc_plans (plan_id TEXT PRIMARY KEY, payload TEXT NOT NULL, digest TEXT NOT NULL, progress TEXT NOT NULL, outcome TEXT) STRICT;
