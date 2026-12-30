use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use crate::hygiene::{estimate_tokens, scrub_secrets};
use crate::models::{
    DensityLevel, HandoffPacket, HandoffSummary, HarnessKind, ObservationRecord, SessionSnapshot,
    TargetHarness, VerbatimTurn,
};

pub fn default_db_path() -> PathBuf {
    if let Ok(env_path) = std::env::var("MELD_DB_PATH") {
        let trimmed = env_path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Some(data_dir) = dirs::data_dir() {
        return data_dir.join("Meld").join("meld.db");
    }
    if let Some(home) = dirs::home_dir() {
        return home
            .join("Library")
            .join("Application Support")
            .join("Meld")
            .join("meld.db");
    }
    PathBuf::from("meld.db")
}

pub struct NewObservation<'a> {
    pub session_id: Option<&'a str>,
    pub workspace_path: &'a str,
    pub harness: HarnessKind,
    pub kind: &'a str,
    pub title: &'a str,
    pub narrative: &'a str,
    pub facts: &'a [String],
    pub files: &'a [String],
    pub verify_cmd: Option<&'a str>,
    pub raw_ref: Option<&'a str>,
    pub superseded_by: Option<i64>,
}

pub struct MeldStore {
    conn: Connection,
    path: PathBuf,
}

impl MeldStore {
    pub fn open(path: Option<&Path>) -> Result<Self, String> {
        let db_path = match path {
            Some(p) => p.to_path_buf(),
            None => default_db_path(),
        };
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed creating DB parent directory: {e}"))?;
            }
        }
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("Failed opening SQLite DB at {}: {e}", db_path.display()))?;
        let store = Self {
            conn,
            path: db_path,
        };
        store.init_schema()?;
        Ok(store)
    }

    pub fn db_path(&self) -> &Path {
        &self.path
    }

    fn init_schema(&self) -> Result<(), String> {
        self.conn
            .execute_batch(
                r#"
                PRAGMA journal_mode=WAL;
                PRAGMA busy_timeout=5000;
                PRAGMA foreign_keys=ON;
                PRAGMA synchronous=NORMAL;

                CREATE TABLE IF NOT EXISTS sessions (
                    id                  TEXT PRIMARY KEY,
                    harness             TEXT NOT NULL,
                    native_session_id   TEXT NOT NULL,
                    workspace_path      TEXT NOT NULL,
                    git_branch          TEXT,
                    model               TEXT,
                    transcript_path     TEXT NOT NULL,
                    byte_offset         INTEGER NOT NULL DEFAULT 0,
                    file_inode          INTEGER,
                    active_input_tokens INTEGER NOT NULL DEFAULT 0,
                    active_output_tokens INTEGER NOT NULL DEFAULT 0,
                    context_window_size INTEGER NOT NULL DEFAULT 200000,
                    usable_window_size  INTEGER NOT NULL DEFAULT 160000,
                    cum_input_tokens    INTEGER NOT NULL DEFAULT 0,
                    cum_cache_create_5m INTEGER NOT NULL DEFAULT 0,
                    cum_cache_create_1h INTEGER NOT NULL DEFAULT 0,
                    cum_cache_read      INTEGER NOT NULL DEFAULT 0,
                    cum_output_tokens   INTEGER NOT NULL DEFAULT 0,
                    est_cost_usd        REAL NOT NULL DEFAULT 0.0,
                    loop_risk           TEXT NOT NULL DEFAULT 'none',
                    loop_reason         TEXT,
                    last_compact_at     INTEGER,
                    status              TEXT NOT NULL DEFAULT 'active',
                    started_at          INTEGER NOT NULL,
                    last_activity_at    INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_sessions_workspace_active
                    ON sessions(workspace_path, last_activity_at DESC);

                CREATE TABLE IF NOT EXISTS turn_usage (
                    session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    dedup_key           TEXT NOT NULL,
                    is_sidechain        INTEGER NOT NULL DEFAULT 0,
                    after_compact_seq   INTEGER NOT NULL DEFAULT 0,
                    model               TEXT,
                    input_tokens        INTEGER NOT NULL DEFAULT 0,
                    cache_create_5m     INTEGER NOT NULL DEFAULT 0,
                    cache_create_1h     INTEGER NOT NULL DEFAULT 0,
                    cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
                    output_tokens       INTEGER NOT NULL DEFAULT 0,
                    cost_usd            REAL,
                    stop_reason         TEXT,
                    recorded_at         INTEGER NOT NULL,
                    PRIMARY KEY (session_id, dedup_key)
                );

                CREATE TABLE IF NOT EXISTS observations (
                    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id          TEXT REFERENCES sessions(id) ON DELETE SET NULL,
                    workspace_path      TEXT NOT NULL,
                    harness             TEXT NOT NULL,
                    kind                TEXT NOT NULL,
                    title               TEXT NOT NULL,
                    narrative           TEXT NOT NULL,
                    facts_json          TEXT NOT NULL DEFAULT '[]',
                    files_json          TEXT NOT NULL DEFAULT '[]',
                    verify_cmd          TEXT,
                    raw_ref             TEXT,
                    content_hash        TEXT NOT NULL,
                    superseded_by       INTEGER REFERENCES observations(id),
                    est_tokens          INTEGER NOT NULL DEFAULT 0,
                    created_at          INTEGER NOT NULL,
                    deleted_at          INTEGER
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_obs_workspace_hash
                    ON observations(workspace_path, content_hash);
                CREATE INDEX IF NOT EXISTS idx_obs_timeline
                    ON observations(workspace_path, created_at DESC)
                    WHERE deleted_at IS NULL;

                CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
                    title, narrative, facts_json, files_json,
                    content='observations', content_rowid='id',
                    tokenize='porter unicode61'
                );

                CREATE TRIGGER IF NOT EXISTS observations_ai AFTER INSERT ON observations BEGIN
                    INSERT INTO observations_fts(rowid, title, narrative, facts_json, files_json)
                    VALUES (new.id, new.title, new.narrative, new.facts_json, new.files_json);
                END;

                CREATE TRIGGER IF NOT EXISTS observations_ad AFTER DELETE ON observations BEGIN
                    INSERT INTO observations_fts(observations_fts, rowid, title, narrative, facts_json, files_json)
                    VALUES ('delete', old.id, old.title, old.narrative, old.facts_json, old.files_json);
                END;

                CREATE TRIGGER IF NOT EXISTS observations_au AFTER UPDATE ON observations BEGIN
                    INSERT INTO observations_fts(observations_fts, rowid, title, narrative, facts_json, files_json)
                    VALUES ('delete', old.id, old.title, old.narrative, old.facts_json, old.files_json);
                    INSERT INTO observations_fts(rowid, title, narrative, facts_json, files_json)
                    VALUES (new.id, new.title, new.narrative, new.facts_json, new.files_json);
                END;

                CREATE TABLE IF NOT EXISTS handoffs (
                    id                  TEXT PRIMARY KEY,
                    source_session_id   TEXT REFERENCES sessions(id) ON DELETE SET NULL,
                    source_harness      TEXT NOT NULL,
                    workspace_path      TEXT NOT NULL,
                    git_branch          TEXT,
                    git_head_sha        TEXT,
                    goal                TEXT NOT NULL,
                    done_with_proof     TEXT NOT NULL,
                    next_steps          TEXT NOT NULL,
                    decisions_json      TEXT NOT NULL DEFAULT '[]',
                    ruled_out_json      TEXT NOT NULL DEFAULT '[]',
                    open_questions_json TEXT NOT NULL DEFAULT '[]',
                    files_json          TEXT NOT NULL DEFAULT '[]',
                    verify_cmd          TEXT,
                    verbatim_tail_json  TEXT NOT NULL DEFAULT '[]',
                    rendered_md         TEXT NOT NULL,
                    est_tokens          INTEGER NOT NULL DEFAULT 0,
                    created_at          INTEGER NOT NULL,
                    consumed_by_harness TEXT,
                    consumed_at         INTEGER
                );
                CREATE INDEX IF NOT EXISTS idx_handoffs_workspace
                    ON handoffs(workspace_path, created_at DESC);
                "#,
            )
            .map_err(|e| format!("Failed initializing Meld SQLite schema: {e}"))
    }

    pub fn upsert_session(
        &self,
        session: &SessionSnapshot,
        byte_offset: u64,
        file_inode: Option<u64>,
    ) -> Result<(), String> {
        let status = if session.is_live { "active" } else { "idle" };
        let loop_reason = session
            .loop_signal
            .reason
            .as_deref()
            .map(|r| scrub_secrets(r).sanitized);
        let last_compact_at = if session.just_compacted {
            Some(session.last_activity_at)
        } else {
            None
        };

        self.conn
            .execute(
                r#"
                INSERT INTO sessions (
                    id, harness, native_session_id, workspace_path, git_branch, model,
                    transcript_path, byte_offset, file_inode,
                    active_input_tokens, active_output_tokens, context_window_size, usable_window_size,
                    cum_input_tokens, cum_cache_create_5m, cum_cache_create_1h, cum_cache_read,
                    cum_output_tokens, est_cost_usd, loop_risk, loop_reason, last_compact_at,
                    status, started_at, last_activity_at
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6,
                    ?7, ?8, ?9,
                    ?10, ?11, ?12, ?13,
                    ?14, ?15, 0, ?16,
                    ?17, ?18, ?19, ?20, ?21,
                    ?22, ?23, ?24
                )
                ON CONFLICT(id) DO UPDATE SET
                    workspace_path = excluded.workspace_path,
                    git_branch = excluded.git_branch,
                    model = excluded.model,
                    transcript_path = excluded.transcript_path,
                    byte_offset = excluded.byte_offset,
                    file_inode = COALESCE(excluded.file_inode, sessions.file_inode),
                    active_input_tokens = excluded.active_input_tokens,
                    active_output_tokens = excluded.active_output_tokens,
                    context_window_size = excluded.context_window_size,
                    usable_window_size = excluded.usable_window_size,
                    cum_input_tokens = excluded.cum_input_tokens,
                    cum_cache_create_5m = excluded.cum_cache_create_5m,
                    cum_cache_read = excluded.cum_cache_read,
                    cum_output_tokens = excluded.cum_output_tokens,
                    est_cost_usd = excluded.est_cost_usd,
                    loop_risk = excluded.loop_risk,
                    loop_reason = excluded.loop_reason,
                    last_compact_at = COALESCE(excluded.last_compact_at, sessions.last_compact_at),
                    status = excluded.status,
                    last_activity_at = excluded.last_activity_at
                "#,
                params![
                    session.id,
                    session.harness.as_str(),
                    session.native_session_id,
                    session.workspace_path,
                    session.git_branch,
                    session.model,
                    session.transcript_path,
                    byte_offset as i64,
                    file_inode.map(|v| v as i64),
                    session.active_input_tokens as i64,
                    session.active_output_tokens as i64,
                    session.context_window_size as i64,
                    session.usable_window_size as i64,
                    session.cumulative_input_tokens as i64,
                    session.cumulative_cache_create_tokens as i64,
                    session.cumulative_cache_read_tokens as i64,
                    session.cumulative_output_tokens as i64,
                    session.est_cost_usd,
                    session.loop_signal.risk.as_str(),
                    loop_reason,
                    last_compact_at,
                    status,
                    session.last_activity_at,
                    session.last_activity_at,
                ],
            )
            .map_err(|e| format!("Failed upserting session {}: {e}", session.id))?;
        Ok(())
    }

    pub fn save_handoff(&self, packet: &HandoffPacket) -> Result<(), String> {
        let goal = scrub_secrets(&packet.goal).sanitized;
        let rendered_md = scrub_secrets(&packet.rendered_md).sanitized;
        let done_json = serde_json::to_string(
            &packet
                .done_with_proof
                .iter()
                .map(|s| scrub_secrets(s).sanitized)
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
        let next_json = serde_json::to_string(
            &packet
                .next_steps
                .iter()
                .map(|s| scrub_secrets(s).sanitized)
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
        let decisions_json = serde_json::to_string(
            &packet
                .decisions
                .iter()
                .map(|s| scrub_secrets(s).sanitized)
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
        let ruled_out_json = serde_json::to_string(
            &packet
                .ruled_out
                .iter()
                .map(|s| scrub_secrets(s).sanitized)
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
        let open_q_json = serde_json::to_string(
            &packet
                .open_questions
                .iter()
                .map(|s| scrub_secrets(s).sanitized)
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
        let files_json = serde_json::to_string(&packet.files).map_err(|e| e.to_string())?;
        let tail_json = serde_json::to_string(
            &packet
                .verbatim_tail
                .iter()
                .map(|t| VerbatimTurn {
                    role: t.role.clone(),
                    text: scrub_secrets(&t.text).sanitized,
                })
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;

        // Check whether source_session_id exists in sessions so FK constraint always succeeds
        let fk_session_id: Option<&str> = {
            let exists: Option<String> = self
                .conn
                .query_row(
                    "SELECT id FROM sessions WHERE id = ?1",
                    params![packet.source_session_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if exists.is_some() {
                Some(packet.source_session_id.as_str())
            } else {
                None
            }
        };

        let verify_cmd = if packet.verify_cmd.trim().is_empty() {
            None
        } else {
            Some(scrub_secrets(&packet.verify_cmd).sanitized)
        };

        self.conn
            .execute(
                r#"
                INSERT INTO handoffs (
                    id, source_session_id, source_harness, workspace_path, git_branch, git_head_sha,
                    goal, done_with_proof, next_steps, decisions_json, ruled_out_json,
                    open_questions_json, files_json, verify_cmd, verbatim_tail_json,
                    rendered_md, est_tokens, created_at
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, NULL,
                    ?6, ?7, ?8, ?9, ?10,
                    ?11, ?12, ?13, ?14,
                    ?15, ?16, ?17
                )
                ON CONFLICT(id) DO UPDATE SET
                    goal = excluded.goal,
                    done_with_proof = excluded.done_with_proof,
                    next_steps = excluded.next_steps,
                    decisions_json = excluded.decisions_json,
                    ruled_out_json = excluded.ruled_out_json,
                    open_questions_json = excluded.open_questions_json,
                    files_json = excluded.files_json,
                    verify_cmd = excluded.verify_cmd,
                    verbatim_tail_json = excluded.verbatim_tail_json,
                    rendered_md = excluded.rendered_md,
                    est_tokens = excluded.est_tokens
                "#,
                params![
                    packet.id,
                    fk_session_id,
                    packet.source_harness.as_str(),
                    packet.workspace_path,
                    packet.git_branch,
                    goal,
                    done_json,
                    next_json,
                    decisions_json,
                    ruled_out_json,
                    open_q_json,
                    files_json,
                    verify_cmd,
                    tail_json,
                    rendered_md,
                    packet.est_tokens as i64,
                    packet.created_at,
                ],
            )
            .map_err(|e| format!("Failed saving handoff {}: {e}", packet.id))?;
        Ok(())
    }

    pub fn list_handoffs(
        &self,
        workspace_path: Option<&str>,
        limit: usize,
    ) -> Result<Vec<HandoffSummary>, String> {
        let cap = limit.clamp(1, 100) as i64;
        let mut results = Vec::new();

        if let Some(ws) = workspace_path.filter(|s| !s.trim().is_empty()) {
            let mut stmt = self
                .conn
                .prepare(
                    r#"
                    SELECT id, source_harness, workspace_path, goal, est_tokens, created_at
                    FROM handoffs
                    WHERE workspace_path = ?1
                    ORDER BY created_at DESC
                    LIMIT ?2
                    "#,
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![ws, cap], |row| {
                    let harness_str: String = row.get(1)?;
                    Ok(HandoffSummary {
                        id: row.get(0)?,
                        source_harness: HarnessKind::from_db_str(&harness_str),
                        workspace_path: row.get(2)?,
                        goal: row.get(3)?,
                        est_tokens: row.get::<_, i64>(4)?.max(0) as u64,
                        created_at: row.get(5)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                results.push(row.map_err(|e| e.to_string())?);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    r#"
                    SELECT id, source_harness, workspace_path, goal, est_tokens, created_at
                    FROM handoffs
                    ORDER BY created_at DESC
                    LIMIT ?1
                    "#,
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![cap], |row| {
                    let harness_str: String = row.get(1)?;
                    Ok(HandoffSummary {
                        id: row.get(0)?,
                        source_harness: HarnessKind::from_db_str(&harness_str),
                        workspace_path: row.get(2)?,
                        goal: row.get(3)?,
                        est_tokens: row.get::<_, i64>(4)?.max(0) as u64,
                        created_at: row.get(5)?,
                    })
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                results.push(row.map_err(|e| e.to_string())?);
            }
        }

        Ok(results)
    }

    pub fn get_handoff(&self, id: &str) -> Result<Option<HandoffPacket>, String> {
        let mut stmt = self
            .conn
            .prepare(
                r#"
                SELECT id, source_session_id, source_harness, workspace_path, git_branch,
                       goal, done_with_proof, next_steps, decisions_json, ruled_out_json,
                       open_questions_json, files_json, verify_cmd, verbatim_tail_json,
                       rendered_md, est_tokens, created_at
                FROM handoffs
                WHERE id = ?1
                "#,
            )
            .map_err(|e| e.to_string())?;

        stmt.query_row(params![id], |row| {
            let source_session_id: Option<String> = row.get(1)?;
            let harness_str: String = row.get(2)?;
            let done_raw: String = row.get(6)?;
            let next_raw: String = row.get(7)?;
            let decisions_raw: String = row.get(8)?;
            let ruled_out_raw: String = row.get(9)?;
            let open_q_raw: String = row.get(10)?;
            let files_raw: String = row.get(11)?;
            let verify_cmd: Option<String> = row.get(12)?;
            let tail_raw: String = row.get(13)?;

            Ok(HandoffPacket {
                id: row.get(0)?,
                source_session_id: source_session_id.unwrap_or_default(),
                source_harness: HarnessKind::from_db_str(&harness_str),
                target_harness: TargetHarness::Antigravity,
                workspace_path: row.get(3)?,
                git_branch: row.get::<_, Option<String>>(4)?.unwrap_or_else(|| "main".into()),
                density: DensityLevel::Balanced,
                goal: row.get(5)?,
                done_with_proof: serde_json::from_str(&done_raw).unwrap_or_else(|_| vec![done_raw]),
                next_steps: serde_json::from_str(&next_raw).unwrap_or_else(|_| vec![next_raw]),
                decisions: serde_json::from_str(&decisions_raw).unwrap_or_default(),
                ruled_out: serde_json::from_str(&ruled_out_raw).unwrap_or_default(),
                open_questions: serde_json::from_str(&open_q_raw).unwrap_or_default(),
                files: serde_json::from_str(&files_raw).unwrap_or_default(),
                verify_cmd: verify_cmd.unwrap_or_default(),
                verbatim_tail: serde_json::from_str(&tail_raw).unwrap_or_default(),
                rendered_md: row.get(14)?,
                est_tokens: row.get::<_, i64>(15)?.max(0) as u64,
                original_tokens: 0,
                reduction_pct: 0.0,
                secrets_masked: 0,
                rules_saved_path: None,
                rules_saved_count: None,
                created_at: row.get(16)?,
            })
        })
        .optional()
        .map_err(|e| e.to_string())
    }

    /// Saves a scrubbed, hash-deduped observation.
    /// Tombstone-safe: if a matching `(workspace_path, content_hash)` row was soft-deleted
    /// (`deleted_at IS NOT NULL`), it is NEVER revived unless `force == true`.
    pub fn save_observation(&self, obs: &NewObservation<'_>, force: bool) -> Result<i64, String> {
        let title = scrub_secrets(obs.title).sanitized;
        let narrative = scrub_secrets(obs.narrative).sanitized;
        let scrubbed_facts: Vec<String> = obs
            .facts
            .iter()
            .map(|f| scrub_secrets(f).sanitized)
            .collect();
        let facts_json = serde_json::to_string(&scrubbed_facts).map_err(|e| e.to_string())?;
        let files_json = serde_json::to_string(obs.files).map_err(|e| e.to_string())?;
        let verify_cmd = obs.verify_cmd.map(|v| scrub_secrets(v).sanitized);

        let norm = |s: &str| -> String {
            s.trim()
                .to_lowercase()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        let hash_input = format!(
            "{}|{}|{}|{}",
            norm(obs.workspace_path),
            norm(obs.kind),
            norm(&title),
            norm(&narrative)
        );
        let content_hash = sha256_hex(hash_input.as_bytes());
        let est_tokens = estimate_tokens(&format!("{title}\n{narrative}\n{facts_json}"));
        let now = Utc::now().timestamp_millis();

        // Check tombstone / existing hash first
        let existing: Option<(i64, Option<i64>)> = self
            .conn
            .query_row(
                "SELECT id, deleted_at FROM observations WHERE workspace_path = ?1 AND content_hash = ?2",
                params![obs.workspace_path, content_hash],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;

        if let Some((existing_id, deleted_at)) = existing {
            if deleted_at.is_some() && !force {
                // Respect soft-delete tombstone: never silently revive deleted memories
                return Ok(existing_id);
            }
            self.conn
                .execute(
                    r#"
                    UPDATE observations
                    SET narrative = ?1,
                        facts_json = ?2,
                        files_json = ?3,
                        verify_cmd = COALESCE(?4, verify_cmd),
                        raw_ref = COALESCE(?5, raw_ref),
                        superseded_by = COALESCE(?6, superseded_by),
                        est_tokens = ?7,
                        deleted_at = CASE WHEN ?8 = 1 THEN NULL ELSE deleted_at END
                    WHERE id = ?9
                    "#,
                    params![
                        narrative,
                        facts_json,
                        files_json,
                        verify_cmd,
                        obs.raw_ref,
                        obs.superseded_by,
                        est_tokens as i64,
                        if force { 1 } else { 0 },
                        existing_id
                    ],
                )
                .map_err(|e| format!("Failed updating observation: {e}"))?;
            return Ok(existing_id);
        }

        // Validate session_id FK if provided
        let fk_session_id = if let Some(sid) = obs.session_id {
            let exists: Option<String> = self
                .conn
                .query_row("SELECT id FROM sessions WHERE id = ?1", params![sid], |r| {
                    r.get(0)
                })
                .optional()
                .map_err(|e| e.to_string())?;
            exists.map(|_| sid)
        } else {
            None
        };

        self.conn
            .execute(
                r#"
                INSERT INTO observations (
                    session_id, workspace_path, harness, kind, title, narrative,
                    facts_json, files_json, verify_cmd, raw_ref, content_hash,
                    superseded_by, est_tokens, created_at, deleted_at
                ) VALUES (
                    ?1, ?2, ?3, ?4, ?5, ?6,
                    ?7, ?8, ?9, ?10, ?11,
                    ?12, ?13, ?14, NULL
                )
                "#,
                params![
                    fk_session_id,
                    obs.workspace_path,
                    obs.harness.as_str(),
                    obs.kind,
                    title,
                    narrative,
                    facts_json,
                    files_json,
                    verify_cmd,
                    obs.raw_ref,
                    content_hash,
                    obs.superseded_by,
                    est_tokens as i64,
                    now,
                ],
            )
            .map_err(|e| format!("Failed inserting observation: {e}"))?;

        Ok(self.conn.last_insert_rowid())
    }

    pub fn soft_delete_observation(&self, id: i64) -> Result<(), String> {
        let now = Utc::now().timestamp_millis();
        self.conn
            .execute(
                "UPDATE observations SET deleted_at = ?1 WHERE id = ?2",
                params![now, id],
            )
            .map_err(|e| format!("Failed soft-deleting observation {id}: {e}"))?;
        Ok(())
    }

    pub fn search_observations(
        &self,
        query: &str,
        workspace_path: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ObservationRecord>, String> {
        let cap = limit.clamp(1, 50) as i64;
        let fts_query = build_safe_fts_query(query);
        let mut results = Vec::new();

        if fts_query.is_empty() {
            let sql = if workspace_path.is_some() {
                r#"
                SELECT id, session_id, workspace_path, harness, kind, title, narrative,
                       facts_json, files_json, verify_cmd, raw_ref, content_hash,
                       superseded_by, est_tokens, created_at, deleted_at
                FROM observations
                WHERE deleted_at IS NULL AND workspace_path = ?1
                ORDER BY created_at DESC
                LIMIT ?2
                "#
            } else {
                r#"
                SELECT id, session_id, workspace_path, harness, kind, title, narrative,
                       facts_json, files_json, verify_cmd, raw_ref, content_hash,
                       superseded_by, est_tokens, created_at, deleted_at
                FROM observations
                WHERE deleted_at IS NULL
                ORDER BY created_at DESC
                LIMIT ?1
                "#
            };
            let mut stmt = self.conn.prepare(sql).map_err(|e| e.to_string())?;
            if let Some(ws) = workspace_path {
                let rows = stmt
                    .query_map(params![ws, cap], map_observation_row)
                    .map_err(|e| e.to_string())?;
                for r in rows {
                    results.push(r.map_err(|e| e.to_string())?);
                }
            } else {
                let rows = stmt
                    .query_map(params![cap], map_observation_row)
                    .map_err(|e| e.to_string())?;
                for r in rows {
                    results.push(r.map_err(|e| e.to_string())?);
                }
            }
            return Ok(results);
        }

        if let Some(ws) = workspace_path.filter(|s| !s.trim().is_empty()) {
            let mut stmt = self
                .conn
                .prepare(
                    r#"
                    SELECT o.id, o.session_id, o.workspace_path, o.harness, o.kind, o.title,
                           o.narrative, o.facts_json, o.files_json, o.verify_cmd, o.raw_ref,
                           o.content_hash, o.superseded_by, o.est_tokens, o.created_at, o.deleted_at
                    FROM observations_fts f
                    JOIN observations o ON o.id = f.rowid
                    WHERE observations_fts MATCH ?1
                      AND o.deleted_at IS NULL
                      AND o.workspace_path = ?2
                    ORDER BY bm25(observations_fts), o.created_at DESC
                    LIMIT ?3
                    "#,
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![fts_query, ws, cap], map_observation_row)
                .map_err(|e| e.to_string())?;
            for r in rows {
                results.push(r.map_err(|e| e.to_string())?);
            }
        } else {
            let mut stmt = self
                .conn
                .prepare(
                    r#"
                    SELECT o.id, o.session_id, o.workspace_path, o.harness, o.kind, o.title,
                           o.narrative, o.facts_json, o.files_json, o.verify_cmd, o.raw_ref,
                           o.content_hash, o.superseded_by, o.est_tokens, o.created_at, o.deleted_at
                    FROM observations_fts f
                    JOIN observations o ON o.id = f.rowid
                    WHERE observations_fts MATCH ?1
                      AND o.deleted_at IS NULL
                    ORDER BY bm25(observations_fts), o.created_at DESC
                    LIMIT ?2
                    "#,
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![fts_query, cap], map_observation_row)
                .map_err(|e| e.to_string())?;
            for r in rows {
                results.push(r.map_err(|e| e.to_string())?);
            }
        }

        Ok(results)
    }

    pub fn journal_mode(&self) -> Result<String, String> {
        self.conn
            .query_row("PRAGMA journal_mode;", [], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())
    }
}

fn map_observation_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ObservationRecord> {
    let harness_str: String = row.get(3)?;
    let facts_raw: String = row.get(7)?;
    let files_raw: String = row.get(8)?;
    Ok(ObservationRecord {
        id: row.get(0)?,
        session_id: row.get(1)?,
        workspace_path: row.get(2)?,
        harness: HarnessKind::from_db_str(&harness_str),
        kind: row.get(4)?,
        title: row.get(5)?,
        narrative: row.get(6)?,
        facts: serde_json::from_str(&facts_raw).unwrap_or_default(),
        files: serde_json::from_str(&files_raw).unwrap_or_default(),
        verify_cmd: row.get(9)?,
        raw_ref: row.get(10)?,
        content_hash: row.get(11)?,
        superseded_by: row.get(12)?,
        est_tokens: row.get::<_, i64>(13)?.max(0) as u64,
        created_at: row.get(14)?,
        deleted_at: row.get(15)?,
    })
}

fn build_safe_fts_query(raw: &str) -> String {
    let terms: Vec<String> = raw
        .split_whitespace()
        .map(|w| {
            w.chars()
                .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
                .collect::<String>()
        })
        .filter(|w| !w.is_empty())
        .map(|w| format!("\"{w}\""))
        .collect();
    terms.join(" AND ")
}

/// Pure-Rust FIPS 180-4 SHA-256 hex digest (zero extra crate dependencies).
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        hex.push_str(&format!("{word:08x}"));
    }
    hex
}
