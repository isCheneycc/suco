// Hand-written, append-only migrations (node:sqlite, no ORM). Never edit an entry a database may
// already have run (a shipped one, or one a development database ran): add a new one. `PRAGMA user_version`
// records how many have been applied. An entry is SQL, or a function for a change that depends on what is there.
import type { DatabaseSync } from "node:sqlite";
import { migrateTaskGenerations } from "./taskGenerations.ts";
import { backfillTaskNumbersAndWaves } from "./taskWaves.ts";
import { backfillTaskWorkMs } from "./taskWorkMs.ts";

export type Migration = string | ((db: DatabaseSync) => void);

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
}

export const MIGRATIONS: readonly Migration[] = [
  // 1: event log, command receipts, outbox, project and thread projections, child process registry
  `
  CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    command_id TEXT
  );

  CREATE TABLE command_receipts (
    command_id TEXT PRIMARY KEY,
    command_type TEXT NOT NULL,
    last_sequence INTEGER,
    committed_at INTEGER NOT NULL
  );

  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    source_sequence INTEGER,
    status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX outbox_pending ON outbox (status, available_at);

  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects (id),
    title TEXT NOT NULL,
    parent_thread_id TEXT,
    root_thread_id TEXT NOT NULL,
    depth INTEGER NOT NULL,
    origin TEXT NOT NULL,
    pinned_at INTEGER,
    archived_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX threads_project ON threads (project_id);
  CREATE INDEX threads_parent ON threads (parent_thread_id);

  -- Child process groups the Host started; rows left by a Host that died are reaped on the next start.
  CREATE TABLE processes (
    pgid INTEGER PRIMARY KEY,
    host_pid INTEGER NOT NULL,
    command TEXT NOT NULL,
    label TEXT NOT NULL,
    started_at INTEGER NOT NULL
  );
  `,
  // 2: the leader's start time (`ps -o lstart`), so orphan reaping can tell our process from a reused pid
  `
  ALTER TABLE processes ADD COLUMN leader_start TEXT;
  `,
  // 3: leader_start is now recorded in UTC; values written in the local zone can no longer be compared, so they
  // are cleared (such rows are never reaped automatically, only kept until their group is gone)
  `
  UPDATE processes SET leader_start = NULL;
  `,
  // 4: conversations: a thread's model and permission mode, its native provider threads, turns, items,
  // the message queue and runtime requests. Threads from before carry a placeholder model the user can change.
  `
  ALTER TABLE threads ADD COLUMN model TEXT NOT NULL
    DEFAULT '{"provider":"claude","model":"default","effort":null,"speed":null,"ultracode":false}';
  ALTER TABLE threads ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'ask';

  CREATE TABLE provider_threads (
    thread_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    native_thread_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, provider)
  );

  CREATE TABLE turns (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'interrupted', 'failed')),
    requested_by TEXT NOT NULL,
    model TEXT NOT NULL,
    native_turn_id TEXT,
    interrupt_requested_at INTEGER,
    error TEXT,
    usage TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    completed_at INTEGER,
    UNIQUE (thread_id, ordinal)
  );
  CREATE INDEX turns_active ON turns (thread_id) WHERE status IN ('pending', 'running');

  CREATE TABLE items (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (thread_id, ordinal)
  );
  CREATE INDEX items_turn ON items (turn_id, ordinal);

  CREATE TABLE queue_entries (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    text TEXT NOT NULL,
    position INTEGER NOT NULL,
    steering INTEGER NOT NULL DEFAULT 0,
    paused_at INTEGER,
    pause_reason TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX queue_entries_thread ON queue_entries (thread_id, position);

  CREATE TABLE runtime_requests (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    ordinal INTEGER NOT NULL,
    request TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'cancelled', 'expired')),
    answer TEXT,
    created_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX runtime_requests_thread ON runtime_requests (thread_id, status);
  `,
  // 5: which ancestor a thread was archived together with (one archived on its own survives an
  // ancestor's delete). Threads archived before count as archived on their own.
  `
  ALTER TABLE threads ADD COLUMN archived_with TEXT;
  `,
  // 6: files sent with a queued message, as JSON. A user message item keeps them in its content.
  `
  ALTER TABLE queue_entries ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';
  `,
  // 7: `/clear`: a thread waiting for its fresh start, and the turn that made it; turns whose file
  // changes were undone.
  `
  ALTER TABLE threads ADD COLUMN context_clear_pending INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN fresh_context INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE turns ADD COLUMN undone_at INTEGER;
  `,
  // 8: cross-provider handoff: the provider conversation each turn ran in and the package it
  // was handed; together they say what a conversation has seen. Turns from before ran in the conversation still
  // bound to their provider (older ones, before a /clear, lie outside the context anyway).
  `
  ALTER TABLE turns ADD COLUMN conversation TEXT;
  ALTER TABLE turns ADD COLUMN handoff TEXT;
  UPDATE turns SET conversation = (
    SELECT p.native_thread_id FROM provider_threads p
    WHERE p.thread_id = turns.thread_id AND p.provider = json_extract(turns.model, '$.provider')
  ) WHERE started_at IS NOT NULL;
  CREATE INDEX turns_conversation ON turns (thread_id, conversation);
  `,
  // 9: delegation: tasks, the task a turn works on, and who wrote a queued message.
  `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    requester_thread_id TEXT NOT NULL,
    child_thread_id TEXT NOT NULL,
    title TEXT NOT NULL,
    task TEXT NOT NULL,
    context TEXT,
    project_id TEXT,
    target TEXT NOT NULL,
    context_mode TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    source TEXT NOT NULL,
    generation INTEGER NOT NULL,
    status TEXT NOT NULL,
    summary TEXT,
    error TEXT,
    outer_task_id TEXT,
    outer_generation INTEGER,
    started_at INTEGER,
    result_turn_id TEXT,
    ordinal INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX tasks_requester ON tasks (requester_thread_id);
  CREATE INDEX tasks_child ON tasks (child_thread_id);
  ALTER TABLE turns ADD COLUMN task_id TEXT;
  ALTER TABLE turns ADD COLUMN generation INTEGER;
  ALTER TABLE queue_entries ADD COLUMN origin TEXT NOT NULL DEFAULT 'user';
  ALTER TABLE queue_entries ADD COLUMN task_id TEXT;
  ALTER TABLE queue_entries ADD COLUMN generation INTEGER;
  ALTER TABLE queue_entries ADD COLUMN message_references TEXT NOT NULL DEFAULT '[]';
  `,
  // 10: settings, one row of JSON; missing fields read as their defaults.
  `
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL);
  `,
  // 11: Host bookkeeping by key (when "clear local data" last pruned the log, so its attachment sweep can finish).
  `
  CREATE TABLE host_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  // 12: `queue_entries.message_references` for databases that ran 9 before the column was added to it (development
  // databases from before v0.1 shipped); where 9 already made it, nothing changes. Only this gap is repaired: the
  // databases in use were checked against a new one (2026-12-07); older development snapshots are not supported.
  (db) => {
    if (!hasColumn(db, "queue_entries", "message_references")) {
      db.exec("ALTER TABLE queue_entries ADD COLUMN message_references TEXT NOT NULL DEFAULT '[]'");
    }
  },
  // 13: a delegated task's write scope, JSON paths; NULL: anywhere its permission mode allows.
  `
  ALTER TABLE tasks ADD COLUMN write_scope TEXT;
  `,
  // 14: the latest check of a task's write scope (JSON `ScopeCheck`), NULL until one was made.
  `
  ALTER TABLE tasks ADD COLUMN scope_check TEXT;
  `,
  // 15: the delegations Tab: a task's stable `#N` in its task tree and its wave, the last number each tree
  // gave (kept when tasks or threads are deleted, so numbers are never used twice), and when the user first sent a
  // message in a thread themselves. Existing rows are filled in as the Host would have: numbers in creation order per
  // tree, waves from the request each task's requester was working on (`taskWaves.ts`).
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN number INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN wave_id TEXT;
      ALTER TABLE tasks ADD COLUMN wave_title TEXT;
      ALTER TABLE tasks ADD COLUMN wave_started_at INTEGER;
      CREATE TABLE task_numbers (root_thread_id TEXT PRIMARY KEY, last_number INTEGER NOT NULL);
      ALTER TABLE threads ADD COLUMN user_messaged_at INTEGER;
      UPDATE threads SET user_messaged_at = (
        SELECT min(i.created_at) FROM items i
        WHERE i.thread_id = threads.id AND i.kind = 'user_message'
          AND coalesce(json_extract(i.content, '$.origin'), 'user') = 'user'
      );
    `);
    backfillTaskNumbersAndWaves(db);
  },
  // 16: guests: the provider conversation each model speaks in as a guest of a thread,
  // apart from the thread's main one per provider (`provider_threads`), and the guest (JSON `GuestTurn`) of a turn or
  // a queued message. Rows from before have none.
  `
  CREATE TABLE guest_threads (
    thread_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    native_thread_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, provider, model)
  );
  ALTER TABLE turns ADD COLUMN guest TEXT;
  ALTER TABLE queue_entries ADD COLUMN guest TEXT;
  `,
  // 17: sidebar child conversations: when a delegated thread was brought into the sidebar, and for
  // a child conversation the user started with its parent's summary, the parent position the summary goes up to.
  // Threads from before have neither.
  `
  ALTER TABLE threads ADD COLUMN promoted_at INTEGER;
  ALTER TABLE threads ADD COLUMN parent_summary_through INTEGER;
  `,
  // 18: where a child conversation's parent summary starts (after the parent's last `/clear` when it was made), with
  // 17's end of it. Threads from before have none.
  `
  ALTER TABLE threads ADD COLUMN parent_summary_after INTEGER;
  `,
  // 19: the "改动" Tab: the latest change each conversation recorded of each file of its project
  // (path relative to the project folder), and parallel edits of one file by two conversations, one row for each
  // side, with when that side's agent was told. Both go with their conversation or project (the projector deletes
  // them). Nothing from before is known.
  `
  CREATE TABLE file_touches (
    thread_id TEXT NOT NULL,
    path TEXT NOT NULL,
    project_id TEXT NOT NULL,
    turn_id TEXT,
    source TEXT NOT NULL CHECK (source IN ('tool', 'checkpoint')),
    touched_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, path)
  );
  CREATE INDEX file_touches_project_path ON file_touches (project_id, path, touched_at);
  CREATE TABLE file_conflicts (
    thread_id TEXT NOT NULL,
    other_thread_id TEXT NOT NULL,
    path TEXT NOT NULL,
    project_id TEXT NOT NULL,
    touched_at INTEGER NOT NULL,
    other_touched_at INTEGER NOT NULL,
    notified_at INTEGER,
    PRIMARY KEY (thread_id, other_thread_id, path)
  );
  CREATE INDEX file_conflicts_other ON file_conflicts (other_thread_id);
  CREATE INDEX file_conflicts_project ON file_conflicts (project_id);
  `,
  // 20: keep the latest edit tool's own timestamp on `file_touches` separately from `touched_at`, so a late tool
  // record merged into a later checkpoint record of the same turn keeps when the tool actually wrote.
  `
  ALTER TABLE file_touches ADD COLUMN tool_at INTEGER;
  UPDATE file_touches SET tool_at = touched_at WHERE source = 'tool';
  `,
  // 21: rollback and fork: the provider's id of the last entry a turn left in its
  // conversation, where a copy of that conversation is cut to keep the turn (Claude's message uuids; Codex cuts at
  // the turn's own id). Turns from before have none: a cut after one of them lets the conversation go instead.
  `
  ALTER TABLE turns ADD COLUMN native_anchor TEXT;
  `,
  // 22: positions and turn ordinals a rollback discarded are never used again (a `thread_read` reference handed out
  // to one finds nothing instead of what came after): the highest of each the thread had, kept past the rows.
  `
  ALTER TABLE threads ADD COLUMN ordinal_floor INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE threads ADD COLUMN turn_ordinal_floor INTEGER NOT NULL DEFAULT 0;
  `,
  // 23: sidebar groups: named folds the user puts conversations from any project into, and the
  // group each thread is in. Deleting a group never deletes a thread: the projector moves its threads out first, and
  // the reference lets go by itself too. Threads from before are in none.
  `
  CREATE TABLE groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  ALTER TABLE threads ADD COLUMN group_id TEXT REFERENCES groups (id) ON DELETE SET NULL;
  CREATE INDEX threads_group ON threads (group_id);
  `,
  // 24: side chats: threads with `origin = 'side'` keep where they branched off their
  // main conversation (`SideAnchor`, JSON). Their provider forks are temporary and never bound (`provider_threads`).
  // Threads from before have none.
  `
  ALTER TABLE threads ADD COLUMN side_anchor TEXT;
  `,
  // 25: accumulated active work duration across generations on delegated tasks (milliseconds). Reconstructed from
  // logged `task.created` / `task.changed` events (matching event-log replay), falling back to `completed_at - started_at`
  // for settled rows without events.
  (db) => {
    db.exec("ALTER TABLE tasks ADD COLUMN work_ms INTEGER NOT NULL DEFAULT 0;");
    backfillTaskWorkMs(db);
  },
  // 26: provider-agnostic turn progress checklist (`TurnChecklist`, JSON). NULL until the turn reports one;
  // an explicit empty clear stores `{ steps: [], explanation: null, updatedAt }`.
  `
  ALTER TABLE turns ADD COLUMN checklist TEXT;
  `,
  // 27: provider delivery status for answered runtime requests (`pending` / `delivered` / `failed` / `uncertain`),
  // stored separately from answer content so retries and history distinguish delivered vs failed/uncertain outcomes.
  `
  ALTER TABLE runtime_requests ADD COLUMN delivery_status TEXT;
  `,
  // 28: delivery status on `command_receipts` so `request.respond` retries with the same `commandId` preserve the
  // provider delivery outcome even if the `runtime_requests` row is later deleted by a rollback.
  `
  ALTER TABLE command_receipts ADD COLUMN delivery_status TEXT;
  `,
  // 29: backfill `command_receipts.delivery_status` for pre-v28 `request.respond` receipts in a single O(E + R) pass
  // over relevant events and `runtime_requests`, marking unconfirmable legacy receipts `uncertain` so upgrading a
  // large v27/v28 database stays well within startup timeout and never returns a fake success on retry.
  (db) => {
    const receipts = db
      .prepare(
        "SELECT command_id FROM command_receipts WHERE command_type = 'request.respond' AND delivery_status IS NULL",
      )
      .all() as { command_id: string }[];
    if (receipts.length === 0) return;

    type Status = "pending" | "delivered" | "failed" | "uncertain";
    const valid = new Set<string>(["pending", "delivered", "failed", "uncertain"]);
    const targetCommands = new Set(receipts.map((r) => r.command_id));

    // One sequential scan over request lifecycle events builds in-memory lookups by commandId / requestId.
    const answeredByCommand = new Map<string, { sequence: number; requestId: string }>();
    const deliveriesByRequest = new Map<string, Array<{ sequence: number; status: Status }>>();
    const openedKindByRequest = new Map<string, string>();

    const eventRows = db
      .prepare(
        `SELECT sequence, type, command_id, payload
         FROM events
         WHERE type IN ('request.answered', 'request.deliveryUpdated', 'request.opened')
         ORDER BY sequence ASC`,
      )
      .all() as Array<{ sequence: number; type: string; command_id: string | null; payload: string }>;

    for (const ev of eventRows) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(ev.payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (ev.type === "request.answered") {
        if (!ev.command_id || !targetCommands.has(ev.command_id)) continue;
        if (typeof parsed.requestId === "string" && parsed.requestId.length > 0) {
          answeredByCommand.set(ev.command_id, { sequence: ev.sequence, requestId: parsed.requestId });
        }
      } else if (ev.type === "request.deliveryUpdated") {
        const reqId = parsed.requestId;
        const status = parsed.status;
        if (typeof reqId === "string" && reqId.length > 0 && typeof status === "string" && valid.has(status)) {
          let list = deliveriesByRequest.get(reqId);
          if (!list) {
            list = [];
            deliveriesByRequest.set(reqId, list);
          }
          list.push({ sequence: ev.sequence, status: status as Status });
        }
      } else if (ev.type === "request.opened") {
        const record = parsed.request as { id?: unknown; request?: { kind?: unknown } } | undefined;
        if (typeof record?.id === "string" && typeof record.request?.kind === "string") {
          openedKindByRequest.set(record.id, record.request.kind);
        }
      }
    }

    const requestRows = new Map<string, { deliveryStatus: string | null; kind: string | null }>();
    for (const row of db
      .prepare("SELECT id, delivery_status, json_extract(request, '$.kind') AS kind FROM runtime_requests")
      .all() as Array<{ id: string; delivery_status: string | null; kind: string | null }>) {
      requestRows.set(row.id, { deliveryStatus: row.delivery_status, kind: row.kind });
    }

    const update = db.prepare("UPDATE command_receipts SET delivery_status = ? WHERE command_id = ?");
    for (const { command_id } of receipts) {
      let resolved: Status = "uncertain";
      const answered = answeredByCommand.get(command_id);
      if (answered) {
        const deliveries = deliveriesByRequest.get(answered.requestId);
        let latestDelivery: Status | null = null;
        if (deliveries) {
          for (let i = deliveries.length - 1; i >= 0; i--) {
            if (deliveries[i]!.sequence >= answered.sequence) {
              latestDelivery = deliveries[i]!.status;
              break;
            }
          }
        }
        if (latestDelivery) {
          resolved = latestDelivery;
        } else {
          const reqRow = requestRows.get(answered.requestId);
          if (reqRow?.deliveryStatus && valid.has(reqRow.deliveryStatus)) {
            resolved = reqRow.deliveryStatus as Status;
          } else if (
            reqRow?.kind === "delegation_approval" ||
            openedKindByRequest.get(answered.requestId) === "delegation_approval"
          ) {
            resolved = "delivered";
          }
        }
      }
      update.run(resolved, command_id);
    }
  },
  // 30: device credentials and one-use pairing grants. Secrets are never stored in plaintext.
  `
  CREATE TABLE device_sessions (
    session_id TEXT PRIMARY KEY NOT NULL,
    subject_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    scopes TEXT NOT NULL CHECK(json_type(scopes) = 'array'),
    auth_version INTEGER NOT NULL CHECK(auth_version >= 1),
    token_hash TEXT UNIQUE NOT NULL CHECK(length(token_hash) = 64),
    attachment_token_hash TEXT UNIQUE NOT NULL CHECK(length(attachment_token_hash) = 64),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    last_seen_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE pairing_codes (
    pairing_id TEXT PRIMARY KEY NOT NULL,
    code_hash TEXT UNIQUE NOT NULL CHECK(length(code_hash) = 64),
    subject_id TEXT NOT NULL,
    scopes TEXT NOT NULL CHECK(json_type(scopes) = 'array'),
    environment_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    revoked_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0)
  ) STRICT;
  `,
  // 31: pre-v24 receipts have no provable owner or intent. They can never authorize a retry.
  `
  ALTER TABLE device_sessions ADD COLUMN is_bootstrap INTEGER NOT NULL DEFAULT 0 CHECK(is_bootstrap IN (0,1));
  ALTER TABLE command_receipts ADD COLUMN actor_id TEXT;
  ALTER TABLE command_receipts ADD COLUMN command_digest TEXT CHECK(length(command_digest) = 64);
  ALTER TABLE command_receipts ADD COLUMN result_json TEXT;
  ALTER TABLE runtime_requests ADD COLUMN runtime_instance_id TEXT;
  ALTER TABLE runtime_requests ADD COLUMN pending_version INTEGER NOT NULL DEFAULT 1 CHECK(pending_version >= 1);
  `,
  // 32: bind projects, threads and turns to one execution workspace.
  migrateWorkspaces,
  // 33: one immutable capture per outbox version. Historical turns have no invented evidence.
  `
  CREATE TABLE turn_change_sets (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
    workspace_version INTEGER NOT NULL CHECK(workspace_version > 0), checkout_id TEXT,
    turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
    capture_version INTEGER NOT NULL CHECK(capture_version > 0),
    before_ref TEXT, after_ref TEXT, before_tree TEXT, after_tree TEXT, scope_prefix TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','captured','incomplete','failed','unavailable')),
    complete INTEGER NOT NULL CHECK(complete = (status = 'captured')),
    failure_reason TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    UNIQUE(turn_id, capture_version)
  ) STRICT;
  CREATE INDEX change_sets_workspace ON turn_change_sets(workspace_id);
  CREATE INDEX change_sets_checkout ON turn_change_sets(checkout_id);
  CREATE TABLE turn_file_changes (
    change_set_id TEXT NOT NULL REFERENCES turn_change_sets(id) ON DELETE CASCADE,
    repo_path TEXT NOT NULL, old_repo_path TEXT,
    change_type TEXT NOT NULL CHECK(change_type IN ('add','modify','delete','rename')),
    before_present INTEGER NOT NULL CHECK(before_present IN (0,1)), before_digest TEXT, before_mode TEXT,
    after_present INTEGER NOT NULL CHECK(after_present IN (0,1)), after_digest TEXT, after_mode TEXT,
    tool_evidence TEXT NOT NULL CHECK(json_type(tool_evidence)='array'),
    runtime_evidence TEXT NOT NULL CHECK(json_type(runtime_evidence)='object'),
    peer_touched INTEGER NOT NULL CHECK(peer_touched IN (0,1)),
    attribution TEXT NOT NULL CHECK(attribution IN ('confirmed','conflict','unknown')),
    attribution_reason TEXT,
    PRIMARY KEY(change_set_id, repo_path),
    CHECK((change_type='rename') = (old_repo_path IS NOT NULL))
  ) STRICT;
  CREATE INDEX file_changes_path ON turn_file_changes(repo_path);
  CREATE INDEX file_changes_old_path ON turn_file_changes(old_repo_path) WHERE old_repo_path IS NOT NULL;
  CREATE INDEX file_changes_dest ON turn_file_changes(json_extract(runtime_evidence,'$.physicalKey'));
  CREATE INDEX file_changes_source ON turn_file_changes(json_extract(runtime_evidence,'$.oldPhysicalKey'));
  CREATE VIEW captured_touches AS
    WITH endpoints AS (
      SELECT change_set_id,repo_path,json_extract(runtime_evidence,'$.physicalKey') AS physical_key,tool_evidence
        FROM turn_file_changes WHERE attribution!='unknown'
      UNION ALL
      SELECT change_set_id,old_repo_path,json_extract(runtime_evidence,'$.oldPhysicalKey'),tool_evidence
        FROM turn_file_changes WHERE attribution!='unknown' AND old_repo_path IS NOT NULL
    )
    SELECT h.project_id,t.thread_id,t.id AS turn_id,t.completed_at AS touched_at,
      substr(e.repo_path,length(s.scope_prefix)+1) AS path,e.physical_key
    FROM endpoints e JOIN turn_change_sets s ON s.id=e.change_set_id
      JOIN turns t ON t.id=s.turn_id JOIN threads h ON h.id=t.thread_id
    WHERE h.origin!='side' AND EXISTS(
        SELECT 1 FROM json_each(e.tool_evidence) k WHERE json_extract(k.value,'$.repoPath')=e.repo_path
          AND json_extract(k.value,'$.physicalKey')=e.physical_key)
      AND s.capture_version=(SELECT max(capture_version) FROM turn_change_sets WHERE turn_id=t.id);
  CREATE INDEX capture_effects ON outbox(source_sequence,kind);
  CREATE INDEX capture_events ON events(json_extract(payload,'$.set.turnId')) WHERE type='files.turnCaptured';
  `,
  // 34: recovery evidence survives deletion of the turns, workspace and checkpoint refs.
  `
  CREATE TABLE restore_plans (
    plan_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('turn_undo','thread_rollback')),
    operation_id TEXT, command_id TEXT UNIQUE, thread_id TEXT NOT NULL, from_turn_id TEXT NOT NULL,
    scope_version TEXT NOT NULL, workspace_id TEXT NOT NULL, workspace_version INTEGER NOT NULL CHECK(workspace_version>0),
    checkout_id TEXT NOT NULL, checkout_identity_json TEXT NOT NULL CHECK(json_type(checkout_identity_json)='object'),
    change_set_refs_json TEXT NOT NULL CHECK(json_type(change_set_refs_json)='array'),
    actor_id TEXT NOT NULL, auth_version INTEGER NOT NULL CHECK(auth_version>0), expires_at INTEGER NOT NULL,
    backup_ref TEXT, status TEXT NOT NULL CHECK(status IN ('prepared','writing','committed','aborted','partial','unknown')),
    outcome_detail TEXT, resolved_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    CHECK((command_id IS NULL)=(operation_id IS NULL)),
    CHECK(status IN ('prepared','aborted') OR command_id IS NOT NULL),
    CHECK(resolved_at IS NULL OR status IN ('partial','unknown')),
    UNIQUE(environment_id,kind,thread_id,operation_id)
  ) STRICT;
  CREATE INDEX restore_frozen ON restore_plans(environment_id,workspace_id,checkout_id)
    WHERE status IN ('partial','unknown') AND resolved_at IS NULL;
  CREATE INDEX restore_expiry ON restore_plans(expires_at) WHERE status='prepared';
  CREATE TABLE restore_plan_files (
    plan_id TEXT NOT NULL REFERENCES restore_plans(plan_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK(ordinal>=0), repo_path TEXT NOT NULL, physical_key TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('restore','remove')),
    expected_present INTEGER NOT NULL CHECK(expected_present IN (0,1)), expected_digest TEXT, expected_mode INTEGER,
    expected_identity_json TEXT NOT NULL CHECK(json_type(expected_identity_json)='object'),
    target_present INTEGER NOT NULL CHECK(target_present IN (0,1)), target_digest TEXT, target_mode INTEGER,
    backup_present INTEGER CHECK(backup_present IN (0,1)), backup_digest TEXT, backup_mode INTEGER, backup_ref TEXT,
    step_state TEXT NOT NULL CHECK(step_state IN ('pending','backed_up','written','verified','failed')),
    updated_at INTEGER NOT NULL, PRIMARY KEY(plan_id,ordinal), UNIQUE(plan_id,repo_path), UNIQUE(plan_id,physical_key),
    CHECK((action='restore')=target_present),
    CHECK(expected_present=(expected_digest IS NOT NULL) AND expected_present=(expected_mode IS NOT NULL)),
    CHECK(target_present=(target_digest IS NOT NULL) AND target_present=(target_mode IS NOT NULL)),
    CHECK(backup_present=(backup_digest IS NOT NULL) AND backup_present=(backup_mode IS NOT NULL))
  ) STRICT;
  `,
  // 35: resources. Deferred composite foreign keys prevent a committed shell or a cross-environment reference.
  `
  ALTER TABLE queue_entries RENAME COLUMN attachments TO resources;
  CREATE TABLE blobs (
    environment_id TEXT NOT NULL, digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
    size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 20971520), created_at INTEGER NOT NULL,
    PRIMARY KEY(environment_id,digest), UNIQUE(environment_id,digest,size)
  ) STRICT;
  CREATE TABLE manifests (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, entry_path TEXT NOT NULL CHECK(length(entry_path)>0 AND instr(entry_path,char(0))=0 AND instr(entry_path,char(92))=0
      AND entry_path NOT GLOB '[A-Za-z]:*' AND entry_path NOT GLOB '*['||char(1)||'-'||char(31)||char(127)||']*'
      AND '/'||entry_path||'/' NOT LIKE '%//%' AND '/'||entry_path||'/' NOT LIKE '%/./%' AND '/'||entry_path||'/' NOT LIKE '%/../%'),
    digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
    total_size INTEGER NOT NULL CHECK(total_size BETWEEN 0 AND 20971520), created_at INTEGER NOT NULL,
    UNIQUE(environment_id,id),
    FOREIGN KEY(id,entry_path) REFERENCES manifest_entries(manifest_id,path) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TABLE manifest_entries (
    manifest_id TEXT NOT NULL, environment_id TEXT NOT NULL, path TEXT NOT NULL CHECK(length(path)>0 AND instr(path,char(0))=0 AND instr(path,char(92))=0
      AND path NOT GLOB '[A-Za-z]:*' AND path NOT GLOB '*['||char(1)||'-'||char(31)||char(127)||']*'
      AND '/'||path||'/' NOT LIKE '%//%' AND '/'||path||'/' NOT LIKE '%/./%' AND '/'||path||'/' NOT LIKE '%/../%'),
    blob_digest TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL CHECK(length(mime) BETWEEN 1 AND 200),
    PRIMARY KEY(manifest_id,path), UNIQUE(manifest_id,path COLLATE NOCASE),
    FOREIGN KEY(environment_id,manifest_id) REFERENCES manifests(environment_id,id) ON DELETE CASCADE,
    FOREIGN KEY(environment_id,blob_digest,size) REFERENCES blobs(environment_id,digest,size)
  ) STRICT;
  CREATE INDEX entry_blob ON manifest_entries(environment_id,blob_digest);
  -- Source ids are provenance. Forked messages, annotations and leases can outlive the original thread/turn.
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT,
    title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 255),
    kind TEXT NOT NULL CHECK(kind IN ('html','image','file','bundle')), head_revision_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(environment_id,id),
    FOREIGN KEY(environment_id,id,head_revision_id) REFERENCES artifact_revisions(environment_id,artifact_id,id)
      DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE INDEX artifact_thread ON artifacts(environment_id,thread_id,updated_at);
  CREATE TABLE artifact_revisions (
    id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, environment_id TEXT NOT NULL, manifest_id TEXT NOT NULL,
    parent_revision_id TEXT, author_kind TEXT NOT NULL CHECK(author_kind IN ('user','agent','system')),
    author_id TEXT NOT NULL, source_turn_id TEXT, created_at INTEGER NOT NULL, UNIQUE(environment_id,artifact_id,id),
    FOREIGN KEY(environment_id,artifact_id) REFERENCES artifacts(environment_id,id) ON DELETE CASCADE,
    FOREIGN KEY(environment_id,manifest_id) REFERENCES manifests(environment_id,id),
    FOREIGN KEY(environment_id,artifact_id,parent_revision_id) REFERENCES artifact_revisions(environment_id,artifact_id,id),
    CHECK(parent_revision_id IS NULL OR parent_revision_id!=id)
  ) STRICT;
  CREATE UNIQUE INDEX revision_root ON artifact_revisions(artifact_id) WHERE parent_revision_id IS NULL;
  CREATE UNIQUE INDEX revision_child ON artifact_revisions(parent_revision_id) WHERE parent_revision_id IS NOT NULL;
  CREATE INDEX revision_manifest ON artifact_revisions(manifest_id);
  CREATE TABLE user_inputs (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, blob_digest TEXT NOT NULL,
    media_kind TEXT NOT NULL CHECK(media_kind IN ('image','file')), name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 255),
    mime TEXT NOT NULL CHECK(length(mime) BETWEEN 1 AND 200), size INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('staged','committed','deleted')), created_at INTEGER NOT NULL,
    committed_at INTEGER, expires_at INTEGER, actor_id TEXT NOT NULL,
    CHECK(state='deleted' OR (state='staged' AND committed_at IS NULL AND expires_at>created_at AND expires_at IS NOT NULL)
      OR (state='committed' AND committed_at IS NOT NULL AND expires_at IS NULL)),
    FOREIGN KEY(environment_id,blob_digest,size) REFERENCES blobs(environment_id,digest,size)
  ) STRICT;
  CREATE INDEX input_expiry ON user_inputs(state,expires_at);
  CREATE INDEX input_blob ON user_inputs(environment_id,blob_digest);
  CREATE TABLE artifact_uploads (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, actor_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
    digest TEXT NOT NULL CHECK(length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
    size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 20971520)
  ) STRICT;
  CREATE INDEX artifact_upload_expiry ON artifact_uploads(expires_at);
  CREATE TABLE workspace_snapshots (
    environment_id TEXT NOT NULL, workspace_id TEXT NOT NULL, repo_path TEXT NOT NULL CHECK(length(repo_path)>0 AND instr(repo_path,char(0))=0 AND instr(repo_path,char(92))=0
      AND repo_path NOT GLOB '[A-Za-z]:*' AND repo_path NOT GLOB '*['||char(1)||'-'||char(31)||char(127)||']*'
      AND '/'||repo_path||'/' NOT LIKE '%//%' AND '/'||repo_path||'/' NOT LIKE '%/./%' AND '/'||repo_path||'/' NOT LIKE '%/../%'),
    digest TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT NOT NULL, mode INTEGER, created_at INTEGER NOT NULL,
    PRIMARY KEY(environment_id,workspace_id,repo_path,digest),
    FOREIGN KEY(environment_id,digest,size) REFERENCES blobs(environment_id,digest,size)
  ) STRICT;
  CREATE TABLE resource_edit_pins (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    resource_key TEXT NOT NULL, ref TEXT NOT NULL CHECK(json_type(ref)='object'),
    expires_at INTEGER NOT NULL, PRIMARY KEY(thread_id,resource_key)
  ) STRICT;
  CREATE INDEX edit_pin_expiry ON resource_edit_pins(expires_at);
  CREATE TABLE annotations (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, artifact_id TEXT NOT NULL, revision_id TEXT NOT NULL,
    file_path TEXT NOT NULL CHECK(length(file_path)>0 AND instr(file_path,char(0))=0 AND instr(file_path,char(92))=0
      AND file_path NOT GLOB '[A-Za-z]:*' AND file_path NOT GLOB '*['||char(1)||'-'||char(31)||char(127)||']*'
      AND '/'||file_path||'/' NOT LIKE '%//%' AND '/'||file_path||'/' NOT LIKE '%/./%' AND '/'||file_path||'/' NOT LIKE '%/../%'), anchor_json TEXT NOT NULL CHECK(json_type(anchor_json)='object'),
    body TEXT NOT NULL CHECK(length(body)>0), author_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','resolved')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    FOREIGN KEY(environment_id,artifact_id,revision_id) REFERENCES artifact_revisions(environment_id,artifact_id,id)
  ) STRICT;
  CREATE INDEX annotation_revision ON annotations(environment_id,artifact_id,revision_id);
  CREATE TABLE preview_sessions (
    id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, host_instance_id TEXT NOT NULL, session_id TEXT NOT NULL,
    actor_id TEXT NOT NULL, artifact_id TEXT NOT NULL, revision_id TEXT NOT NULL, origin TEXT NOT NULL,
    nonce_hash TEXT NOT NULL CHECK(length(nonce_hash)=64 AND nonce_hash NOT GLOB '*[^0-9a-f]*'),
    allowed_actions_json TEXT NOT NULL CHECK(json_type(allowed_actions_json)='array'), expires_at INTEGER NOT NULL,
    revoked_at INTEGER, created_at INTEGER NOT NULL CHECK(created_at<expires_at),
    FOREIGN KEY(environment_id,artifact_id,revision_id) REFERENCES artifact_revisions(environment_id,artifact_id,id)
  ) STRICT;
  CREATE INDEX preview_expiry ON preview_sessions(expires_at);
  CREATE INDEX preview_revision ON preview_sessions(environment_id,artifact_id,revision_id);
  `,
  // 36: A task awaiting approval must keep its isolated checkout across a restart.
  `
  ALTER TABLE workspaces ADD COLUMN checkout_id TEXT;
  ALTER TABLE workspaces ADD COLUMN managed INTEGER NOT NULL DEFAULT 0 CHECK(managed IN (0,1) AND (managed=0 OR kind='worktree'));
  ALTER TABLE workspaces ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'active'
    CHECK(delivery_state IN ('active','delivered','retained','removed'));
  ALTER TABLE tasks ADD COLUMN worktree_id TEXT;
  CREATE TABLE worktree_operations (
    operation_id TEXT PRIMARY KEY, command_id TEXT NOT NULL UNIQUE, environment_id TEXT NOT NULL,
    workspace_id TEXT, source_workspace_id TEXT, common_git_dir_key TEXT,
    kind TEXT NOT NULL CHECK(kind IN ('create','deliver','retain','remove')),
    branch TEXT, base_ref TEXT, target_branch TEXT, target_path TEXT,
    status TEXT NOT NULL CHECK(status IN ('pending','committed','failed','conflict')),
    result_json TEXT, error_code TEXT, error_message TEXT, actor_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX worktree_history ON worktree_operations(workspace_id,kind,status);
  `,
  // 37: Host-only ownership of Codex archives. No backfill of pre-existing native conversations.
  `
  CREATE TABLE codex_archives (native_thread_id TEXT PRIMARY KEY) STRICT;
  CREATE INDEX codex_main_owners ON provider_threads(native_thread_id) WHERE provider='codex';
  CREATE INDEX codex_guest_owners ON guest_threads(native_thread_id) WHERE provider='codex';
  `,
  // 38: Persist expected permission mode on queued entries/turns (R1-4) and promoted side origin on threads (R1-5).
  `
  ALTER TABLE queue_entries ADD COLUMN expected_permission_mode TEXT;
  ALTER TABLE turns ADD COLUMN expected_permission_mode TEXT;
  ALTER TABLE threads ADD COLUMN promoted_from_side_id TEXT;
  `,
  // 39: Persist explicitly selected skill mentions on queued entries (NULL distinguishes legacy entries from empty []).
  `
  ALTER TABLE queue_entries ADD COLUMN skill_mentions TEXT;
  `,
  // 40: Persist applied reasoning effort and its source on turns (NULL on legacy rows).
  `
  ALTER TABLE turns ADD COLUMN applied_effort TEXT;
  ALTER TABLE turns ADD COLUMN effort_source TEXT;
  `,
  // 41: Support async front-of-queue skill preparation and migrate legacy skill_provider_changed pause reasons.
  `
  ALTER TABLE queue_entries ADD COLUMN preparing INTEGER NOT NULL DEFAULT 0 CHECK(preparing IN (0, 1));
  ALTER TABLE queue_entries ADD COLUMN prepare_id TEXT;
  UPDATE queue_entries SET pause_reason = 'skill_unavailable' WHERE pause_reason = 'skill_provider_changed';
  `,
  // 42: Persist task deliveries and index all resource owners.
  // Project from the final row inside the writer's transaction. The same SELECT backfills old
  // databases, copies forked items and follows side promotion, rollback and edit-pin expiry.
  function migrateResourcePins(db: DatabaseSync) {
    db.exec(`
 ALTER TABLE tasks ADD COLUMN resources TEXT;
 CREATE TABLE resource_pins(
 environment_id TEXT NOT NULL,owner_kind TEXT NOT NULL CHECK(owner_kind IN ('item','queue','task','edit_pin','turn_origin')),
 owner_id TEXT NOT NULL,thread_id TEXT NOT NULL,resource_key TEXT NOT NULL,artifact_id TEXT,
 ref_json TEXT NOT NULL CHECK(json_type(ref_json)='object'),
 PRIMARY KEY(owner_kind,owner_id,thread_id,resource_key)
 ) STRICT;
 CREATE INDEX pins_environment ON resource_pins(environment_id,resource_key);
 CREATE INDEX pins_artifact ON resource_pins(artifact_id);
 CREATE INDEX pins_thread ON resource_pins(thread_id,owner_kind);
 `);
    for (const [table, kind, id, thread, refs, column] of [
      ["items", "item", "id", "thread_id", "json_extract(s.content,'$.resources')", "content"],
      ["queue_entries", "queue", "id", "thread_id", "s.resources", "resources"],
      ["tasks", "task", "id", "requester_thread_id", "s.resources", "resources"],
      ["resource_edit_pins", "edit_pin", "resource_key", "thread_id", "json_array(json(s.ref))", "ref"],
    ] as const) {
      const insert = `INSERT INTO resource_pins
 SELECT DISTINCT j.value->>'environmentId','${kind}',s.${id},s.${thread},
 json_array(j.value->>'environmentId',j.value->>'kind',coalesce(j.value->>'revisionId',j.value->>'inputId',
 json_array(j.value->>'workspaceId',j.value->>'repoPath',j.value->>'digest'))),
 j.value->>'artifactId', j.value FROM ${table} s,json_each(${refs}) j`;
      const add = insert + ` WHERE s.${id}=NEW.${id} AND s.${thread}=NEW.${thread} ON CONFLICT DO NOTHING;`;
      const remove = `DELETE FROM resource_pins WHERE owner_kind='${kind}' AND owner_id=OLD.${id} AND thread_id=OLD.${thread};`;
      db.exec(`${insert} WHERE true ON CONFLICT DO NOTHING;
 CREATE TRIGGER pin_${kind} AFTER INSERT ON ${table} BEGIN ${add} END;
 CREATE TRIGGER repin_${kind} AFTER UPDATE OF ${column},${thread} ON ${table} BEGIN ${remove} ${add} END;
 CREATE TRIGGER unpin_${kind} AFTER DELETE ON ${table} BEGIN ${remove} END;`);
    }
    const origins = `INSERT INTO resource_pins SELECT a.environment_id,'turn_origin',coalesce(a.turn_id,a.id),a.thread_id,
 json_array(a.environment_id,'artifact_revision',r.id),a.id,
 json_object('kind','artifact_revision','artifactId',a.id,'environmentId',a.environment_id,'revisionId',r.id,
 'manifestId',m.id,'entryPath',m.entry_path,'title',a.title,'artifactKind',a.kind,'size',e.size,'mime',e.mime)
 FROM artifacts a JOIN threads t ON t.id=a.thread_id JOIN artifact_revisions r ON r.id=a.head_revision_id
 JOIN manifests m ON m.id=r.manifest_id JOIN manifest_entries e ON e.manifest_id=m.id AND e.path=m.entry_path
 WHERE (a.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns WHERE id=a.turn_id AND thread_id=t.id))`;
    db.exec(`${origins};
 CREATE TRIGGER pin_origin AFTER INSERT ON artifact_revisions BEGIN
 DELETE FROM resource_pins WHERE owner_kind='turn_origin' AND artifact_id=NEW.artifact_id;
 ${origins} AND a.id=NEW.artifact_id;
 END;
 CREATE TRIGGER move_origin AFTER UPDATE OF thread_id ON artifacts BEGIN
 UPDATE resource_pins SET thread_id=NEW.thread_id WHERE owner_kind='turn_origin' AND artifact_id=NEW.id; END;
 CREATE TRIGGER drop_origin AFTER DELETE ON artifacts BEGIN
 DELETE FROM resource_pins WHERE owner_kind='turn_origin' AND artifact_id=OLD.id; END;
 CREATE TRIGGER unpin_turn AFTER DELETE ON turns BEGIN
 DELETE FROM resource_pins WHERE owner_kind='turn_origin' AND owner_id=OLD.id AND thread_id=OLD.thread_id; END;
 CREATE TRIGGER unpin_thread AFTER DELETE ON threads BEGIN
 DELETE FROM resource_pins WHERE owner_kind='turn_origin' AND thread_id=OLD.id; END;`);
  },
  // 43: Full-text trigram search index (FTS5) and ordering/partial indexes for fast ⌘K message search
  // and conversation request history reads. Triggers keep items_fts synchronized on every item write;
  // small histories (<= 2000 messages) backfill synchronously, while large histories record a resumable
  // cursor in host_meta so Host startup never blocks past the client ready timeout.
  function migrateMessageSearchFts(db: DatabaseSync) {
    const bodyExpr = `CASE WHEN json_valid($COL) THEN coalesce(json_extract($COL, '$.text'), '') ||
      CASE WHEN json_type($COL, '$.resources') = 'array' THEN ' ' || coalesce((
        SELECT group_concat(coalesce(CASE WHEN j.value->>'kind' = 'artifact_revision'
          THEN j.value->>'title' ELSE j.value->>'name' END, ''), ' ')
        FROM json_each(json_extract($COL, '$.resources')) j), '') ELSE '' END
    ELSE '' END`;
    const newBody = bodyExpr.replaceAll("$COL", "NEW.content");
    const rowBody = bodyExpr.replaceAll("$COL", "content");
    db.exec(`
      CREATE INDEX items_search_order
        ON items (created_at DESC, id DESC)
        WHERE kind IN ('user_message', 'assistant_message');
      CREATE INDEX items_search_marked
        ON items (created_at DESC, id DESC)
        WHERE kind IN ('user_message', 'assistant_message')
          AND (instr(content, '{suco-model') > 0 OR instr(content, '[suco-thread:') > 0);
      CREATE INDEX runtime_requests_ordinal
        ON runtime_requests (thread_id, ordinal DESC);
      CREATE VIRTUAL TABLE items_fts USING fts5(
        body,
        content='',
        contentless_delete=1,
        tokenize='trigram'
      );
      CREATE TRIGGER items_fts_ai AFTER INSERT ON items
      WHEN NEW.kind IN ('user_message', 'assistant_message')
      BEGIN
        INSERT INTO items_fts(rowid, body) VALUES (NEW.rowid, ${newBody});
      END;
      CREATE TRIGGER items_fts_au AFTER UPDATE OF kind, content ON items
      BEGIN
        DELETE FROM items_fts WHERE rowid = OLD.rowid;
        INSERT INTO items_fts(rowid, body)
        SELECT NEW.rowid, ${newBody}
        WHERE NEW.kind IN ('user_message', 'assistant_message');
      END;
      CREATE TRIGGER items_fts_ad AFTER DELETE ON items
      WHEN OLD.kind IN ('user_message', 'assistant_message')
      BEGIN
        DELETE FROM items_fts WHERE rowid = OLD.rowid;
      END;
    `);
    const stats = db
      .prepare(
        "SELECT count(*) AS n, coalesce(max(rowid), 0) AS max_rowid FROM items WHERE kind IN ('user_message', 'assistant_message')",
      )
      .get() as { n: number; max_rowid: number };
    if (stats.n === 0) return;
    if (stats.n <= 2000) {
      db.exec(`
        INSERT INTO items_fts(rowid, body)
          SELECT rowid, ${rowBody}
          FROM items
          WHERE kind IN ('user_message', 'assistant_message');
      `);
      return;
    }
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ cursor: 0, target: stats.max_rowid }));
  },
  // 44: Shared composer stashes and 24h grace pins for popped/deleted stash attachments.
  // Rebuilds resource_pins without renaming the old table so existing triggers on other tables keep referencing
  // resource_pins unchanged, while expanding owner_kind to include 'stash' and 'stash_grace'.
  function migrateComposerStashes(db: DatabaseSync) {
    const savedTriggers = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%resource_pins%'")
      .all() as { name: string; sql: string }[];
    for (const { name } of savedTriggers) {
      db.exec(`DROP TRIGGER ${name};`);
    }
    db.exec(`
      CREATE TABLE composer_stashes (
        id TEXT PRIMARY KEY,
        doc_json TEXT NOT NULL CHECK(json_type(doc_json) = 'object'),
        text TEXT NOT NULL,
        resources TEXT NOT NULL DEFAULT '[]' CHECK(json_type(resources) = 'array'),
        source_kind TEXT NOT NULL CHECK(source_kind IN ('thread', 'side', 'home')),
        source_thread_id TEXT,
        source_project_id TEXT,
        source_title TEXT NOT NULL,
        source_workspace_key TEXT,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX composer_stashes_created ON composer_stashes (created_at DESC, id DESC);

      CREATE TABLE stash_resource_pins (
        resource_key TEXT PRIMARY KEY,
        ref TEXT NOT NULL CHECK(json_type(ref) = 'object'),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX stash_resource_pins_expiry ON stash_resource_pins (expires_at);

      CREATE TABLE resource_pins_new (
        environment_id TEXT NOT NULL,
        owner_kind TEXT NOT NULL CHECK(owner_kind IN ('item','queue','task','edit_pin','turn_origin','stash','stash_grace')),
        owner_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        resource_key TEXT NOT NULL,
        artifact_id TEXT,
        ref_json TEXT NOT NULL CHECK(json_type(ref_json) = 'object'),
        PRIMARY KEY(owner_kind, owner_id, thread_id, resource_key)
      ) STRICT;
      INSERT INTO resource_pins_new
        SELECT environment_id, owner_kind, owner_id, thread_id, resource_key, artifact_id, ref_json
        FROM resource_pins;
      DROP TABLE resource_pins;
      ALTER TABLE resource_pins_new RENAME TO resource_pins;
      CREATE INDEX pins_environment ON resource_pins(environment_id, resource_key);
      CREATE INDEX pins_artifact ON resource_pins(artifact_id);
      CREATE INDEX pins_thread ON resource_pins(thread_id, owner_kind);
    `);
    for (const { sql } of savedTriggers) {
      db.exec(sql);
    }
    const stashPinInsert = `INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'environmentId', 'stash', s.id, '',
        json_array(j.value->>'environmentId', j.value->>'kind', coalesce(j.value->>'revisionId', j.value->>'inputId',
          json_array(j.value->>'workspaceId', j.value->>'repoPath', j.value->>'digest'))),
        j.value->>'artifactId', j.value
      FROM composer_stashes s, json_each(s.resources) j
      WHERE s.id = NEW.id ON CONFLICT DO NOTHING;`;
    const stashPinRemove = `DELETE FROM resource_pins WHERE owner_kind = 'stash' AND owner_id = OLD.id AND thread_id = '';`;
    const gracePinInsert = `INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'environmentId', 'stash_grace', s.resource_key, '',
        json_array(j.value->>'environmentId', j.value->>'kind', coalesce(j.value->>'revisionId', j.value->>'inputId',
          json_array(j.value->>'workspaceId', j.value->>'repoPath', j.value->>'digest'))),
        j.value->>'artifactId', j.value
      FROM stash_resource_pins s, json_each(json_array(json(s.ref))) j
      WHERE s.resource_key = NEW.resource_key ON CONFLICT DO NOTHING;`;
    const gracePinRemove = `DELETE FROM resource_pins WHERE owner_kind = 'stash_grace' AND owner_id = OLD.resource_key AND thread_id = '';`;
    db.exec(`
      CREATE TRIGGER pin_stash AFTER INSERT ON composer_stashes BEGIN ${stashPinInsert} END;
      CREATE TRIGGER repin_stash AFTER UPDATE OF resources ON composer_stashes BEGIN ${stashPinRemove} ${stashPinInsert} END;
      CREATE TRIGGER unpin_stash AFTER DELETE ON composer_stashes BEGIN ${stashPinRemove} END;
      CREATE TRIGGER pin_stash_grace AFTER INSERT ON stash_resource_pins BEGIN ${gracePinInsert} END;
      CREATE TRIGGER repin_stash_grace AFTER UPDATE OF ref ON stash_resource_pins BEGIN ${gracePinRemove} ${gracePinInsert} END;
      CREATE TRIGGER unpin_stash_grace AFTER DELETE ON stash_resource_pins BEGIN ${gracePinRemove} END;
    `);
  },
  // 45: Keep follow-up selections across queuing, approval and Host restart.
  "ALTER TABLE tasks ADD COLUMN followup_model TEXT;",
  // 46: Persist Generative UI submitted action refs on queued user messages for cross-restart deduplication.
  "ALTER TABLE queue_entries ADD COLUMN ui_action TEXT;",
  // 47: Session links or sender identity, carried through queue recovery.
  "ALTER TABLE queue_entries ADD COLUMN session_context TEXT;",
  // 48: Associate in-flight or uncertain message-question replies with their source item and question indices.
  "ALTER TABLE queue_entries ADD COLUMN question_reply TEXT;",
  // 49: Project assistant `suco-ui` fences and structured `blocks` to initially visible search text in
  // sparse `item_search_text` and `items_fts` (leaving user messages and plain assistant messages on the
  // existing pure-SQL path). Small historical UI sets (<= 200) backfill synchronously; larger sets reuse
  // the existing `items_fts_backfill` resumable cursor so Host startup never blocks.
  function migrateAssistantUiSearchIndex(db: DatabaseSync) {
    const bodyExpr = `CASE WHEN json_valid($COL) THEN coalesce(json_extract($COL, '$.text'), '') ||
      CASE WHEN json_type($COL, '$.resources') = 'array' THEN ' ' || coalesce((
        SELECT group_concat(coalesce(CASE WHEN j.value->>'kind' = 'artifact_revision'
          THEN j.value->>'title' ELSE j.value->>'name' END, ''), ' ')
        FROM json_each(json_extract($COL, '$.resources')) j), '') ELSE '' END
    ELSE '' END`;
    const newBody = bodyExpr.replaceAll("$COL", "NEW.content");
    db.exec(`
      CREATE TABLE item_search_text (
        item_rowid INTEGER PRIMARY KEY,
        body TEXT NOT NULL
      ) STRICT;
      DROP TRIGGER IF EXISTS items_fts_ai;
      DROP TRIGGER IF EXISTS items_fts_au;
      DROP TRIGGER IF EXISTS items_fts_ad;
      CREATE TRIGGER items_fts_ai AFTER INSERT ON items
      WHEN NEW.kind IN ('user_message', 'assistant_message')
      BEGIN
        INSERT OR REPLACE INTO item_search_text(item_rowid, body)
          SELECT NEW.rowid, suco_assistant_search_text(NEW.content)
          WHERE NEW.kind = 'assistant_message'
            AND (NEW.content LIKE '%suco-ui%' OR instr(NEW.content, '"blocks"') > 0);
        INSERT INTO items_fts(rowid, body) VALUES (
          NEW.rowid,
          coalesce(
            (SELECT body FROM item_search_text WHERE item_rowid = NEW.rowid),
            ${newBody}
          )
        );
      END;
      CREATE TRIGGER items_fts_au AFTER UPDATE OF kind, content ON items
      BEGIN
        DELETE FROM item_search_text WHERE item_rowid = OLD.rowid;
        DELETE FROM items_fts WHERE rowid = OLD.rowid;
        INSERT OR REPLACE INTO item_search_text(item_rowid, body)
          SELECT NEW.rowid, suco_assistant_search_text(NEW.content)
          WHERE NEW.kind = 'assistant_message'
            AND (NEW.content LIKE '%suco-ui%' OR instr(NEW.content, '"blocks"') > 0);
        INSERT INTO items_fts(rowid, body)
          SELECT NEW.rowid,
            coalesce(
              (SELECT body FROM item_search_text WHERE item_rowid = NEW.rowid),
              ${newBody}
            )
          WHERE NEW.kind IN ('user_message', 'assistant_message');
      END;
      CREATE TRIGGER items_fts_ad AFTER DELETE ON items
      WHEN OLD.kind IN ('user_message', 'assistant_message')
      BEGIN
        DELETE FROM item_search_text WHERE item_rowid = OLD.rowid;
        DELETE FROM items_fts WHERE rowid = OLD.rowid;
      END;
    `);
    const existingBackfill = db.prepare("SELECT value FROM host_meta WHERE key = 'items_fts_backfill'").get() as
      | { value: string }
      | undefined;
    if (existingBackfill) {
      const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
      let target = maxRow.m;
      try {
        const parsed = JSON.parse(existingBackfill.value) as { target?: unknown };
        if (typeof parsed.target === "number" && Number.isInteger(parsed.target) && parsed.target > target) {
          target = parsed.target;
        }
      } catch {
        // Keep current max rowid as target.
      }
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(JSON.stringify({ cursor: 0, target, scope: "all" }));
      return;
    }
    const pending = db
      .prepare(
        `SELECT rowid
         FROM items
         WHERE kind = 'assistant_message'
           AND (content LIKE '%suco-ui%' OR instr(content, '"blocks"') > 0)
         ORDER BY rowid ASC
         LIMIT 201`,
      )
      .all() as { rowid: number }[];
    if (pending.length === 0) return;
    if (pending.length <= 200) {
      const delFts = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insSearch = db.prepare(
        `INSERT OR REPLACE INTO item_search_text(item_rowid, body)
         SELECT rowid, suco_assistant_search_text(content) FROM items WHERE rowid = ?`,
      );
      const insFts = db.prepare(
        "INSERT INTO items_fts(rowid, body) SELECT item_rowid, body FROM item_search_text WHERE item_rowid = ?",
      );
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      for (const { rowid } of pending) {
        delFts.run(rowid);
        insSearch.run(rowid);
        insFts.run(rowid);
      }
      return;
    }
    const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ cursor: 0, target: maxRow.m, scope: "ui" }));
  },
  // 50: Compatibility guard for `context_compaction` items (`ItemContent` discriminator added in protocol 51)
  // so older Hosts reject opening a database that may hold persisted compaction records.
  function migrateContextCompactionCompatibility() {},
  // 51: Extend sparse `item_search_text` / `items_fts` triggers and backfill to project assistant `openui` fences
  // alongside `suco-ui` and structured `blocks`, and guard older 50-migration Hosts from opening protocol 52 DBs
  // that may hold `openuiFence` action refs.
  function migrateOpenUiSearchIndex(db: DatabaseSync) {
    const bodyExpr = `CASE WHEN json_valid($COL) THEN coalesce(json_extract($COL, '$.text'), '') ||
      CASE WHEN json_type($COL, '$.resources') = 'array' THEN ' ' || coalesce((
        SELECT group_concat(coalesce(CASE WHEN j.value->>'kind' = 'artifact_revision'
          THEN j.value->>'title' ELSE j.value->>'name' END, ''), ' ')
        FROM json_each(json_extract($COL, '$.resources')) j), '') ELSE '' END
    ELSE '' END`;
    const newBody = bodyExpr.replaceAll("$COL", "NEW.content");
    db.exec(`
      DROP TRIGGER IF EXISTS items_fts_ai;
      DROP TRIGGER IF EXISTS items_fts_au;
      CREATE TRIGGER items_fts_ai AFTER INSERT ON items
      WHEN NEW.kind IN ('user_message', 'assistant_message')
      BEGIN
        INSERT OR REPLACE INTO item_search_text(item_rowid, body)
          SELECT NEW.rowid, suco_assistant_search_text(NEW.content)
          WHERE NEW.kind = 'assistant_message'
            AND (NEW.content LIKE '%suco-ui%' OR NEW.content LIKE '%openui%' OR instr(NEW.content, '"blocks"') > 0);
        INSERT INTO items_fts(rowid, body) VALUES (
          NEW.rowid,
          coalesce(
            (SELECT body FROM item_search_text WHERE item_rowid = NEW.rowid),
            ${newBody}
          )
        );
      END;
      CREATE TRIGGER items_fts_au AFTER UPDATE OF kind, content ON items
      BEGIN
        DELETE FROM item_search_text WHERE item_rowid = OLD.rowid;
        DELETE FROM items_fts WHERE rowid = OLD.rowid;
        INSERT OR REPLACE INTO item_search_text(item_rowid, body)
          SELECT NEW.rowid, suco_assistant_search_text(NEW.content)
          WHERE NEW.kind = 'assistant_message'
            AND (NEW.content LIKE '%suco-ui%' OR NEW.content LIKE '%openui%' OR instr(NEW.content, '"blocks"') > 0);
        INSERT INTO items_fts(rowid, body)
          SELECT NEW.rowid,
            coalesce(
              (SELECT body FROM item_search_text WHERE item_rowid = NEW.rowid),
              ${newBody}
            )
          WHERE NEW.kind IN ('user_message', 'assistant_message');
      END;
    `);
    const existingBackfill = db.prepare("SELECT value FROM host_meta WHERE key = 'items_fts_backfill'").get() as
      | { value: string }
      | undefined;
    if (existingBackfill) {
      const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
      let target = maxRow.m;
      let scope: "all" | "ui" = "all";
      try {
        const parsed = JSON.parse(existingBackfill.value) as { target?: unknown; scope?: unknown };
        if (typeof parsed.target === "number" && Number.isInteger(parsed.target) && parsed.target > target) {
          target = parsed.target;
        }
        if (parsed.scope === "ui") {
          scope = "ui";
        }
      } catch {
        // Keep current max rowid as target and scope = "all".
      }
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(JSON.stringify({ cursor: 0, target, scope }));
      return;
    }
    const pending = db
      .prepare(
        `SELECT rowid
         FROM items
         WHERE kind = 'assistant_message'
           AND content LIKE '%openui%'
         ORDER BY rowid ASC
         LIMIT 201`,
      )
      .all() as { rowid: number }[];
    if (pending.length === 0) return;
    if (pending.length <= 200) {
      const delFts = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insSearch = db.prepare(
        `INSERT OR REPLACE INTO item_search_text(item_rowid, body)
         SELECT rowid, suco_assistant_search_text(content) FROM items WHERE rowid = ?`,
      );
      const insFts = db.prepare(
        "INSERT INTO items_fts(rowid, body) SELECT item_rowid, body FROM item_search_text WHERE item_rowid = ?",
      );
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      for (const { rowid } of pending) {
        delFts.run(rowid);
        insSearch.run(rowid);
        insFts.run(rowid);
      }
      return;
    }
    const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ cursor: 0, target: maxRow.m, scope: "ui" }));
  },
  // 52: Re-project historical assistant `openui` and `suco-ui` search text after P1 projector semantic fixes
  // (`@Range`/`@Concat`/`@Flatten`/`@Split` truncation taint propagation, `@Split` trim/drop-empty parity,
  // dynamic-root rejection parity, and shared fence scanner HTML-comment/raw-HTML/math-block handling)
  // by reusing `items_fts_backfill` without narrowing an existing `"all"` scope.
  function migrateOpenUiSearchProjectionV2(db: DatabaseSync) {
    const existingBackfill = db.prepare("SELECT value FROM host_meta WHERE key = 'items_fts_backfill'").get() as
      | { value: string }
      | undefined;
    if (existingBackfill) {
      const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
      let target = maxRow.m;
      let scope: "all" | "ui" = "all";
      try {
        const parsed = JSON.parse(existingBackfill.value) as { target?: unknown; scope?: unknown };
        if (typeof parsed.target === "number" && Number.isInteger(parsed.target) && parsed.target > target) {
          target = parsed.target;
        }
        if (parsed.scope === "ui") {
          scope = "ui";
        }
      } catch {
        // Keep current max rowid as target and scope = "all".
      }
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(JSON.stringify({ cursor: 0, target, scope }));
      return;
    }
    const pending = db
      .prepare(
        `SELECT rowid
         FROM items
         WHERE kind = 'assistant_message'
           AND (content LIKE '%openui%' OR content LIKE '%suco-ui%' OR instr(content, '"blocks"') > 0)
         ORDER BY rowid ASC
         LIMIT 201`,
      )
      .all() as { rowid: number }[];
    if (pending.length === 0) return;
    if (pending.length <= 200) {
      const delFts = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insSearch = db.prepare(
        `INSERT OR REPLACE INTO item_search_text(item_rowid, body)
         SELECT rowid, suco_assistant_search_text(content) FROM items WHERE rowid = ?`,
      );
      const insFts = db.prepare(
        "INSERT INTO items_fts(rowid, body) SELECT item_rowid, body FROM item_search_text WHERE item_rowid = ?",
      );
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      for (const { rowid } of pending) {
        delFts.run(rowid);
        insSearch.run(rowid);
        insFts.run(rowid);
      }
      return;
    }
    const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ cursor: 0, target: maxRow.m, scope: "ui" }));
  },
  // 53: Re-project historical assistant `suco-ui` fences and structured `blocks` search text after Stage 4
  // switches legacy UI blocks to the zero-layout read-only summary / static root flowchart reader, reusing
  // `items_fts_backfill` without narrowing an existing unfinished `"all"` backfill scope or modifying raw items.
  function migrateLegacyUiReadOnlySearchProjection(db: DatabaseSync) {
    const existingBackfill = db.prepare("SELECT value FROM host_meta WHERE key = 'items_fts_backfill'").get() as
      | { value: string }
      | undefined;
    if (existingBackfill) {
      const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
      let target = maxRow.m;
      let scope: "all" | "ui" = "all";
      try {
        const parsed = JSON.parse(existingBackfill.value) as { target?: unknown; scope?: unknown };
        if (typeof parsed.target === "number" && Number.isInteger(parsed.target) && parsed.target > target) {
          target = parsed.target;
        }
        if (parsed.scope === "ui") {
          scope = "ui";
        }
      } catch {
        // Keep current max rowid as target and scope = "all".
      }
      db.prepare(
        `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      ).run(JSON.stringify({ cursor: 0, target, scope }));
      return;
    }
    const pending = db
      .prepare(
        `SELECT rowid
         FROM items
         WHERE kind = 'assistant_message'
           AND (content LIKE '%openui%' OR content LIKE '%suco-ui%' OR instr(content, '"blocks"') > 0)
         ORDER BY rowid ASC
         LIMIT 201`,
      )
      .all() as { rowid: number }[];
    if (pending.length === 0) return;
    if (pending.length <= 200) {
      const delFts = db.prepare("DELETE FROM items_fts WHERE rowid = ?");
      const insSearch = db.prepare(
        `INSERT OR REPLACE INTO item_search_text(item_rowid, body)
         SELECT rowid, suco_assistant_search_text(content) FROM items WHERE rowid = ?`,
      );
      const insFts = db.prepare(
        "INSERT INTO items_fts(rowid, body) SELECT item_rowid, body FROM item_search_text WHERE item_rowid = ?",
      );
      delFts.setReadBigInts(true);
      insFts.setReadBigInts(true);
      for (const { rowid } of pending) {
        delFts.run(rowid);
        insSearch.run(rowid);
        insFts.run(rowid);
      }
      return;
    }
    const maxRow = db.prepare("SELECT coalesce(max(rowid), 0) AS m FROM items").get() as { m: number };
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES ('items_fts_backfill', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ cursor: 0, target: maxRow.m, scope: "ui" }));
  },
  // 54: Add first-class `artifacts.role` (`deliverable` vs `capture`) so observational tool captures are
  // separated from conversation deliverables without overloading `author_kind` or hardcoding provider tool
  // names at query time. Backfills historical tool captures (`kind = 'image'`) to `capture` while keeping
  // completed native `image_generation` outputs and explicitly revised artifacts as `deliverable`.
  function migrateArtifactRole(db: DatabaseSync) {
    db.exec(
      "ALTER TABLE artifacts ADD COLUMN role TEXT NOT NULL DEFAULT 'deliverable' CHECK(role IN ('deliverable','capture'));",
    );
    if (!db.prepare("SELECT 1 FROM artifacts WHERE kind = 'image' LIMIT 1").get()) return;

    const completedImageGenRevs = new Set<string>();
    const nonGenToolCaptureRevs = new Set<string>();

    // 1. Authoritative state for currently live `tool_call` items.
    const liveToolRows = db
      .prepare(
        `SELECT json_extract(j.value, '$.revisionId') AS revisionId,
           CASE WHEN json_extract(i.content, '$.status') = 'completed'
             AND json_extract(i.content, '$.tool.kind') = 'other'
             AND json_extract(i.content, '$.tool.name') = 'image_generation'
             AND json_extract(i.content, '$.tool.category') = 'image' THEN 1 ELSE 0 END AS isGen
         FROM items i,
           json_each(CASE WHEN json_type(i.content, '$.resources') = 'array' THEN json_extract(i.content, '$.resources') ELSE '[]' END) j
         WHERE i.kind = 'tool_call'
           AND json_extract(j.value, '$.kind') = 'artifact_revision'`,
      )
      .all() as { revisionId: string | null; isGen: number }[];
    for (const row of liveToolRows) {
      if (!row.revisionId) continue;
      if (row.isGen === 1) completedImageGenRevs.add(row.revisionId);
      else nonGenToolCaptureRevs.add(row.revisionId);
    }

    // 2. Final recorded state for deleted/rolled-back `tool_call` items preserved in append-only `events`.
    // Group only `(item.id, max(sequence))` first so full event payloads are never buffered into a temp sort tree.
    const historicalToolRows = db
      .prepare(
        `WITH latest_deleted AS (
           SELECT max(e.sequence) AS seq
           FROM events e
           WHERE e.type = 'item.recorded'
             AND json_extract(e.payload, '$.item.id') IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM items i WHERE i.id = json_extract(e.payload, '$.item.id')
             )
           GROUP BY json_extract(e.payload, '$.item.id')
         )
         SELECT json_extract(j.value, '$.revisionId') AS revisionId,
           CASE WHEN json_extract(e.payload, '$.item.status') = 'completed'
             AND json_extract(e.payload, '$.item.tool.kind') = 'other'
             AND json_extract(e.payload, '$.item.tool.name') = 'image_generation'
             AND json_extract(e.payload, '$.item.tool.category') = 'image' THEN 1 ELSE 0 END AS isGen
         FROM latest_deleted l
         JOIN events e ON e.sequence = l.seq,
           json_each(CASE WHEN json_type(e.payload, '$.item.resources') = 'array' THEN json_extract(e.payload, '$.item.resources') ELSE '[]' END) j
         WHERE json_extract(e.payload, '$.item.kind') = 'tool_call'
           AND json_extract(j.value, '$.kind') = 'artifact_revision'`,
      )
      .all() as { revisionId: string | null; isGen: number }[];
    for (const row of historicalToolRows) {
      if (!row.revisionId) continue;
      if (row.isGen === 1) completedImageGenRevs.add(row.revisionId);
      else nonGenToolCaptureRevs.add(row.revisionId);
    }

    // 3. Any `artifact.published` event from `saveImageSync` (`command_id GLOB 'suco:image:*'`, case-sensitive)
    // that did not belong to a completed native `image_generation` tool call is a historical tool capture.
    const imagePublishRows = db
      .prepare(
        `SELECT json_extract(e.payload, '$.revision.id') AS revisionId
         FROM events e
         WHERE e.type = 'artifact.published'
           AND e.command_id GLOB 'suco:image:*'`,
      )
      .all() as { revisionId: string | null }[];
    for (const row of imagePublishRows) {
      if (row.revisionId && !completedImageGenRevs.has(row.revisionId)) {
        nonGenToolCaptureRevs.add(row.revisionId);
      }
    }

    // 4. Mark image artifacts without explicit non-system child revisions as `capture` when their root
    // revision is a `system` capture or a legacy pre-`system` tool capture (excluding completed native image_generation).
    const rootImages = db
      .prepare(
        `SELECT a.id AS artifactId, r.id AS rootRevisionId, r.author_kind AS authorKind
         FROM artifacts a
         JOIN artifact_revisions r
           ON r.artifact_id = a.id AND r.environment_id = a.environment_id AND r.parent_revision_id IS NULL
         WHERE a.kind = 'image'
           AND NOT EXISTS (
             SELECT 1 FROM artifact_revisions c
             WHERE c.artifact_id = a.id AND c.environment_id = a.environment_id
               AND c.parent_revision_id IS NOT NULL AND c.author_kind != 'system'
           )`,
      )
      .all() as { artifactId: string; rootRevisionId: string; authorKind: string }[];

    const markCapture = db.prepare("UPDATE artifacts SET role = 'capture' WHERE id = ?");
    for (const row of rootImages) {
      if (completedImageGenRevs.has(row.rootRevisionId)) continue;
      if (row.authorKind === "system" || nonGenToolCaptureRevs.has(row.rootRevisionId)) {
        markCapture.run(row.artifactId);
      }
    }
  },
  // 55: Add `resource_handles` monotonic short-handle table with deterministic backfill for existing
  // immutable resources (artifact revisions, committed user inputs, workspace snapshots — no historical
  // delivery backfill), add persistence columns for queue inline/failed asset bindings and task deliverable
  // overflow metadata, and extend item/queue pin triggers to cover closed `inlineAssets` bindings.
  `
  CREATE TABLE resource_handles (
    serial INTEGER PRIMARY KEY AUTOINCREMENT,
    environment_id TEXT NOT NULL,
    resource_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(environment_id, resource_key)
  ) STRICT;

  INSERT OR IGNORE INTO resource_handles (environment_id, resource_key, created_at)
  SELECT environment_id, resource_key, created_at
  FROM (
    SELECT
      environment_id,
      json_array(environment_id, 'artifact_revision', id) AS resource_key,
      created_at,
      1 AS kind_rank
    FROM artifact_revisions
    UNION ALL
    SELECT
      environment_id,
      json_array(environment_id, 'user_input', id) AS resource_key,
      created_at,
      2 AS kind_rank
    FROM user_inputs
    WHERE state = 'committed'
    UNION ALL
    SELECT
      environment_id,
      json_array(environment_id, 'workspace_file', json_array(workspace_id, repo_path, digest)) AS resource_key,
      created_at,
      3 AS kind_rank
    FROM workspace_snapshots
  )
  ORDER BY created_at ASC, kind_rank ASC, resource_key ASC;

  ALTER TABLE queue_entries ADD COLUMN inline_assets TEXT;
  ALTER TABLE queue_entries ADD COLUMN failed_assets TEXT;
  ALTER TABLE queue_entries ADD COLUMN asset_binding_truncated INTEGER NOT NULL DEFAULT 0 CHECK(asset_binding_truncated IN (0, 1));
  ALTER TABLE tasks ADD COLUMN total_deliverables INTEGER;
  ALTER TABLE tasks ADD COLUMN deliverables_truncated INTEGER NOT NULL DEFAULT 0 CHECK(deliverables_truncated IN (0, 1));

  DROP TRIGGER IF EXISTS pin_item;
  DROP TRIGGER IF EXISTS repin_item;
  CREATE TRIGGER pin_item AFTER INSERT ON items BEGIN
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'environmentId','item',s.id,s.thread_id,
        json_array(j.value->>'environmentId',j.value->>'kind',coalesce(j.value->>'revisionId',j.value->>'inputId',
        json_array(j.value->>'workspaceId',j.value->>'repoPath',j.value->>'digest'))),
        j.value->>'artifactId', j.value
      FROM items s, json_each(CASE WHEN json_type(s.content,'$.resources')='array' THEN json_extract(s.content,'$.resources') ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'$.ref.environmentId','item',s.id,s.thread_id,
        json_array(j.value->>'$.ref.environmentId',j.value->>'$.ref.kind',coalesce(j.value->>'$.ref.revisionId',j.value->>'$.ref.inputId',
        json_array(j.value->>'$.ref.workspaceId',j.value->>'$.ref.repoPath',j.value->>'$.ref.digest'))),
        j.value->>'$.ref.artifactId', j.value->'$.ref'
      FROM items s, json_each(CASE WHEN json_type(s.content,'$.inlineAssets')='array' THEN json_extract(s.content,'$.inlineAssets') ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
  END;
  CREATE TRIGGER repin_item AFTER UPDATE OF content, thread_id ON items BEGIN
    DELETE FROM resource_pins WHERE owner_kind='item' AND owner_id=OLD.id AND thread_id=OLD.thread_id;
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'environmentId','item',s.id,s.thread_id,
        json_array(j.value->>'environmentId',j.value->>'kind',coalesce(j.value->>'revisionId',j.value->>'inputId',
        json_array(j.value->>'workspaceId',j.value->>'repoPath',j.value->>'digest'))),
        j.value->>'artifactId', j.value
      FROM items s, json_each(CASE WHEN json_type(s.content,'$.resources')='array' THEN json_extract(s.content,'$.resources') ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'$.ref.environmentId','item',s.id,s.thread_id,
        json_array(j.value->>'$.ref.environmentId',j.value->>'$.ref.kind',coalesce(j.value->>'$.ref.revisionId',j.value->>'$.ref.inputId',
        json_array(j.value->>'$.ref.workspaceId',j.value->>'$.ref.repoPath',j.value->>'$.ref.digest'))),
        j.value->>'$.ref.artifactId', j.value->'$.ref'
      FROM items s, json_each(CASE WHEN json_type(s.content,'$.inlineAssets')='array' THEN json_extract(s.content,'$.inlineAssets') ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
  END;

  DROP TRIGGER IF EXISTS pin_queue;
  DROP TRIGGER IF EXISTS repin_queue;
  CREATE TRIGGER pin_queue AFTER INSERT ON queue_entries BEGIN
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'environmentId','queue',s.id,s.thread_id,
        json_array(j.value->>'environmentId',j.value->>'kind',coalesce(j.value->>'revisionId',j.value->>'inputId',
        json_array(j.value->>'workspaceId',j.value->>'repoPath',j.value->>'digest'))),
        j.value->>'artifactId', j.value
      FROM queue_entries s, json_each(CASE WHEN json_type(s.resources)='array' THEN s.resources ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'$.ref.environmentId','queue',s.id,s.thread_id,
        json_array(j.value->>'$.ref.environmentId',j.value->>'$.ref.kind',coalesce(j.value->>'$.ref.revisionId',j.value->>'$.ref.inputId',
        json_array(j.value->>'$.ref.workspaceId',j.value->>'$.ref.repoPath',j.value->>'$.ref.digest'))),
        j.value->>'$.ref.artifactId', j.value->'$.ref'
      FROM queue_entries s, json_each(CASE WHEN json_type(s.inline_assets)='array' THEN s.inline_assets ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
  END;
  CREATE TRIGGER repin_queue AFTER UPDATE OF resources, inline_assets, thread_id ON queue_entries BEGIN
    DELETE FROM resource_pins WHERE owner_kind='queue' AND owner_id=OLD.id AND thread_id=OLD.thread_id;
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'environmentId','queue',s.id,s.thread_id,
        json_array(j.value->>'environmentId',j.value->>'kind',coalesce(j.value->>'revisionId',j.value->>'inputId',
        json_array(j.value->>'workspaceId',j.value->>'repoPath',j.value->>'digest'))),
        j.value->>'artifactId', j.value
      FROM queue_entries s, json_each(CASE WHEN json_type(s.resources)='array' THEN s.resources ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
    INSERT INTO resource_pins
      SELECT DISTINCT j.value->>'$.ref.environmentId','queue',s.id,s.thread_id,
        json_array(j.value->>'$.ref.environmentId',j.value->>'$.ref.kind',coalesce(j.value->>'$.ref.revisionId',j.value->>'$.ref.inputId',
        json_array(j.value->>'$.ref.workspaceId',j.value->>'$.ref.repoPath',j.value->>'$.ref.digest'))),
        j.value->>'$.ref.artifactId', j.value->'$.ref'
      FROM queue_entries s, json_each(CASE WHEN json_type(s.inline_assets)='array' THEN s.inline_assets ELSE '[]' END) j
      WHERE s.id=NEW.id AND s.thread_id=NEW.thread_id ON CONFLICT DO NOTHING;
  END;
  `,
  // 56: Reconcile pre-final v55 databases (ensure `queue_entries.failed_assets` exists and remove the redundant
  // explicit `resource_handles_env_key` index already covered by `UNIQUE(environment_id, resource_key)`).
  (db) => {
    db.exec("DROP INDEX IF EXISTS resource_handles_env_key;");
    const cols = db.prepare("PRAGMA table_info(queue_entries)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "failed_assets")) {
      db.exec("ALTER TABLE queue_entries ADD COLUMN failed_assets TEXT;");
    }
  },
  // 57: Dedicated file safety evidence projections (`file_turn_evidence` and `file_activity_evidence`)
  // decoupling restore safety and turn capture attribution from permanent `events` and `done` `outbox` rows.
  // Empty/fresh databases are ready immediately; existing databases record a resumable backfill cursor in
  // `host_meta` so startup never scans large `events` histories synchronously.
  function migrateFileEvidence(db: DatabaseSync) {
    db.exec(`
      CREATE TABLE file_turn_evidence (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        start_sequence INTEGER,
        end_sequence INTEGER,
        workspace_id TEXT NOT NULL,
        workspace_version INTEGER NOT NULL CHECK(workspace_version >= 1),
        workspace_json TEXT CHECK(workspace_json IS NULL OR json_type(workspace_json) = 'object'),
        end_workspace_json TEXT CHECK(end_workspace_json IS NULL OR json_type(end_workspace_json) = 'object'),
        capture_effect_id INTEGER,
        capture_settled INTEGER NOT NULL DEFAULT 0 CHECK(capture_settled IN (0, 1)),
        settled_capture_version INTEGER,
        retired_capture_version INTEGER,
        retired_capture_json TEXT CHECK(retired_capture_json IS NULL OR json_type(retired_capture_json) = 'object')
      ) STRICT;
      CREATE INDEX file_turn_evidence_start
        ON file_turn_evidence(start_sequence)
        WHERE start_sequence IS NOT NULL;
      CREATE INDEX file_turn_evidence_end
        ON file_turn_evidence(end_sequence)
        WHERE end_sequence IS NOT NULL;
      CREATE INDEX file_turn_evidence_thread_start
        ON file_turn_evidence(thread_id, start_sequence)
        WHERE start_sequence IS NOT NULL;
      CREATE INDEX file_turn_evidence_thread_end
        ON file_turn_evidence(thread_id, end_sequence)
        WHERE end_workspace_json IS NOT NULL AND end_sequence IS NOT NULL;
      CREATE INDEX file_turn_evidence_capture_effect
        ON file_turn_evidence(capture_effect_id)
        WHERE capture_effect_id IS NOT NULL;
      CREATE INDEX file_turn_evidence_settled_version
        ON file_turn_evidence(settled_capture_version)
        WHERE settled_capture_version IS NOT NULL;

      CREATE TABLE file_activity_evidence (
        sequence INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('command', 'file_change', 'files_touched')),
        thread_id TEXT NOT NULL,
        turn_id TEXT,
        item_id TEXT,
        effect_id INTEGER,
        settled INTEGER NOT NULL DEFAULT 0 CHECK(settled IN (0, 1)),
        detail_json TEXT NOT NULL CHECK(json_type(detail_json) = 'object'),
        workspace_json TEXT CHECK(workspace_json IS NULL OR json_type(workspace_json) = 'object'),
        CHECK(kind = 'files_touched' OR (turn_id IS NOT NULL AND item_id IS NOT NULL))
      ) STRICT;
      CREATE INDEX file_activity_evidence_effect
        ON file_activity_evidence(effect_id)
        WHERE effect_id IS NOT NULL;
      CREATE INDEX file_activity_evidence_item
        ON file_activity_evidence(item_id)
        WHERE kind = 'file_change' AND item_id IS NOT NULL;
      CREATE INDEX file_activity_evidence_thread_ws
        ON file_activity_evidence(thread_id, sequence)
        WHERE workspace_json IS NOT NULL;

      CREATE INDEX outbox_turn_touches_turn
        ON outbox(CASE WHEN json_valid(payload) THEN CASE WHEN json_type(payload, '$.turnId') IS 'text' THEN json_extract(payload, '$.turnId') END END)
        WHERE kind = 'files.turnTouches';
      CREATE INDEX outbox_tool_touches_item
        ON outbox(CASE WHEN json_valid(payload) THEN CASE WHEN json_type(payload, '$.itemId') IS 'text' THEN json_extract(payload, '$.itemId') END END)
        WHERE kind = 'files.toolTouches';
    `);
    const maxRow = db.prepare("SELECT coalesce(max(sequence), 0) AS m FROM events").get() as { m: number };
    if (maxRow.m <= 0) return;
    db.prepare(
      `INSERT INTO host_meta (key, value) VALUES ('file_evidence_backfill', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ).run(JSON.stringify({ cursor: 0, target: maxRow.m }));
  },
  // 58: Per-generation outer-task projection (`task_generations`) so `task_followup` rewriting `tasks.outer_task_id`
  // / `outer_generation` never erases or mixes historical delegation ownership across generations. Backfills each live
  // task's current generation from `tasks` plus surviving earlier generations from `task.created` / `task.changed`
  // events without fabricating pruned history or resurrecting deleted tasks.
  migrateTaskGenerations,
];

import { migrateWorkspaces } from "./workspaces.ts";
