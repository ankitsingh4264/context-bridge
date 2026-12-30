import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  HandoffPacket,
  HandoffSummary,
  HarnessKind,
  ObservationRecord,
  SessionSnapshot,
} from "../shared/types.js";
import { scrubSecrets, scrubStringArray } from "./secretScanner.js";
import { countTokens, truncateToTokens } from "./tokenizer.js";

export interface SaveObservationInput {
  sessionId?: string | null;
  workspacePath: string;
  harness: HarnessKind;
  kind: ObservationRecord["kind"];
  title: string;
  narrative: string;
  facts?: string[];
  files?: string[];
  verifyCmd?: string;
  rawRef?: string;
  supersedesId?: number;
}

export interface SaveObservationResult {
  id: number;
  contentHash: string;
  status: "saved" | "deduped" | "tombstoned";
  supersededId?: number;
  secretsMasked: number;
}

export interface SearchObservationHit {
  id: number;
  kind: ObservationRecord["kind"];
  title: string;
  filesTouched: string[];
  harness: HarnessKind;
  createdAt: number;
  snippet1Line: string;
  estTokens: number;
}

export interface TimelineEntry {
  id: number;
  seq: number;
  kind: ObservationRecord["kind"];
  title: string;
  createdAt: number;
}

export interface TurnUsageInput {
  sessionId: string;
  dedupKey: string;
  isSidechain?: boolean;
  afterCompactSeq?: number;
  model?: string;
  inputTokens: number;
  cacheCreate5m?: number;
  cacheCreate1h?: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd?: number | null;
  stopReason?: string | null;
  recordedAt?: number;
}

const FTS5_SCHEMA_SQL = `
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
`;

const SHADOW_FTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS observations_fts (
  rowid      INTEGER PRIMARY KEY,
  title      TEXT,
  narrative  TEXT,
  facts_json TEXT,
  files_json TEXT
);

CREATE TRIGGER IF NOT EXISTS observations_ai AFTER INSERT ON observations BEGIN
  INSERT OR REPLACE INTO observations_fts(rowid, title, narrative, facts_json, files_json)
  VALUES (new.id, new.title, new.narrative, new.facts_json, new.files_json);
END;

CREATE TRIGGER IF NOT EXISTS observations_ad AFTER DELETE ON observations BEGIN
  DELETE FROM observations_fts WHERE rowid = old.id;
END;

CREATE TRIGGER IF NOT EXISTS observations_au AFTER UPDATE ON observations BEGIN
  INSERT OR REPLACE INTO observations_fts(rowid, title, narrative, facts_json, files_json)
  VALUES (new.id, new.title, new.narrative, new.facts_json, new.files_json);
END;
`;

let cachedSqliteCliPath: string | null | undefined;

function detectSqlite3CliWithFts5(): string | null {
  if (cachedSqliteCliPath !== undefined) return cachedSqliteCliPath;
  const candidates = ["/usr/bin/sqlite3", "sqlite3"];
  for (const bin of candidates) {
    try {
      const out = execFileSync(
        bin,
        [":memory:", "PRAGMA compile_options;"],
        { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
      );
      if (out.includes("ENABLE_FTS5")) {
        cachedSqliteCliPath = bin;
        return bin;
      }
    } catch {
      // Try next candidate
    }
  }
  cachedSqliteCliPath = null;
  return null;
}

function sqlLiteral(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "NULL";
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Resolves the default shared Meld SQLite database path:
 * - `MELD_DB_PATH` env override if present
 * - `~/Library/Application Support/Meld/meld.db` on macOS
 * - `$XDG_DATA_HOME/meld/meld.db` or `~/.local/share/meld/meld.db` elsewhere
 */
export function resolveDefaultDbPath(): string {
  if (process.env.MELD_DB_PATH && process.env.MELD_DB_PATH.trim().length > 0) {
    return process.env.MELD_DB_PATH.trim();
  }
  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Meld",
      "meld.db",
    );
  }
  const xdg =
    process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "meld", "meld.db");
}

function normalizeHashInput(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function computeObservationHash(params: {
  workspacePath: string;
  kind: string;
  title: string;
  narrative: string;
}): string {
  const payload = [
    normalizeHashInput(params.workspacePath),
    normalizeHashInput(params.kind),
    normalizeHashInput(params.title),
    normalizeHashInput(params.narrative),
  ].join("|");
  return crypto.createHash("sha256").update(payload).digest("hex");
}

/**
 * Converts arbitrary search text into a safe FTS5 MATCH expression
 * so file paths, hyphens, colons, or punctuation never trigger FTS5 syntax errors.
 */
function buildSafeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" AND ");
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Shared SQLite WAL + FTS5 working-memory store backed by Node's built-in `node:sqlite`.
 * Matches the exact 5-table schema shared with the Tauri Rust backend (`src-tauri/src/db.rs`).
 *
 * Automatically detects whether the host Node build compiles SQLite with `ENABLE_FTS5`:
 * - When compiled in: executes FTS5 virtual table + triggers natively via `node:sqlite`.
 * - On Node builds without `ENABLE_FTS5` (e.g. Homebrew Node 23.11 on macOS): creates and
 *   queries the real FTS5 virtual table + triggers via system `sqlite3` for file-backed DBs
 *   (preserving 100% binary compatibility with Rust `rusqlite`), or uses an indexed shadow
 *   table fallback for `:memory:` databases.
 */
export class MeldStore {
  readonly dbPath: string;
  readonly fts5Mode: "native" | "sqlite3_cli" | "shadow_fallback";
  private readonly db: DatabaseSync;
  private readonly sqliteCliBin: string | null;

  constructor(dbPath?: string) {
    this.dbPath = dbPath ?? resolveDefaultDbPath();
    if (this.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(this.dbPath, { timeout: 5000 });
    const nativeFts5 = this.probeNativeFts5();
    this.sqliteCliBin =
      !nativeFts5 && this.dbPath !== ":memory:"
        ? detectSqlite3CliWithFts5()
        : null;
    this.fts5Mode = nativeFts5
      ? "native"
      : this.sqliteCliBin
        ? "sqlite3_cli"
        : "shadow_fallback";
    this.initSchema();
  }

  private probeNativeFts5(): boolean {
    try {
      const rows = this.db
        .prepare("PRAGMA compile_options")
        .all() as Array<{ compile_options?: string }>;
      return rows.some((r) => r.compile_options === "ENABLE_FTS5");
    } catch {
      return false;
    }
  }

  private execSqliteCli(sql: string, jsonOutput = false): string {
    if (!this.sqliteCliBin) {
      throw new Error("sqlite3 CLI with FTS5 is unavailable");
    }
    const args = [
      ...(jsonOutput ? ["-json"] : []),
      "-cmd",
      ".timeout 5000",
      this.dbPath,
    ];
    return execFileSync(this.sqliteCliBin, args, {
      input: `PRAGMA foreign_keys=ON;\n${sql}\n`,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  private querySqliteCliJson<T = Record<string, unknown>>(sql: string): T[] {
    const out = this.execSqliteCli(sql, true).trim();
    if (!out) return [];
    // If multiple statements produced JSON output, take the final JSON array line
    const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
    const last = lines[lines.length - 1] ?? "[]";
    try {
      const parsed: unknown = JSON.parse(last);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA synchronous=NORMAL;

      -- 1. Watched harness sessions + incremental parser cursor + live token snapshot
      CREATE TABLE IF NOT EXISTS sessions (
        id                   TEXT PRIMARY KEY,
        harness              TEXT NOT NULL,
        native_session_id    TEXT NOT NULL,
        workspace_path       TEXT NOT NULL,
        git_branch           TEXT,
        model                TEXT,
        transcript_path      TEXT NOT NULL,
        byte_offset          INTEGER NOT NULL DEFAULT 0,
        file_inode           INTEGER,
        active_input_tokens  INTEGER NOT NULL DEFAULT 0,
        active_output_tokens INTEGER NOT NULL DEFAULT 0,
        context_window_size  INTEGER NOT NULL DEFAULT 200000,
        usable_window_size   INTEGER NOT NULL DEFAULT 160000,
        cum_input_tokens     INTEGER NOT NULL DEFAULT 0,
        cum_cache_create_5m  INTEGER NOT NULL DEFAULT 0,
        cum_cache_create_1h  INTEGER NOT NULL DEFAULT 0,
        cum_cache_read       INTEGER NOT NULL DEFAULT 0,
        cum_output_tokens    INTEGER NOT NULL DEFAULT 0,
        est_cost_usd         REAL NOT NULL DEFAULT 0.0,
        loop_risk            TEXT NOT NULL DEFAULT 'none',
        loop_reason          TEXT,
        last_compact_at      INTEGER,
        status               TEXT NOT NULL DEFAULT 'active',
        started_at           INTEGER NOT NULL,
        last_activity_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_workspace_active
        ON sessions(workspace_path, last_activity_at DESC);

      -- 2. Deduplication state for streaming JSONL turns (Last-Write-Wins)
      CREATE TABLE IF NOT EXISTS turn_usage (
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        dedup_key         TEXT NOT NULL,
        is_sidechain      INTEGER NOT NULL DEFAULT 0,
        after_compact_seq INTEGER NOT NULL DEFAULT 0,
        model             TEXT,
        input_tokens      INTEGER NOT NULL DEFAULT 0,
        cache_create_5m   INTEGER NOT NULL DEFAULT 0,
        cache_create_1h   INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens     INTEGER NOT NULL DEFAULT 0,
        cost_usd          REAL,
        stop_reason       TEXT,
        recorded_at       INTEGER NOT NULL,
        PRIMARY KEY (session_id, dedup_key)
      );

      -- 3. Distilled working-memory observations (scrubbed, hash-deduped, tombstone-safe)
      CREATE TABLE IF NOT EXISTS observations (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id     TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        workspace_path TEXT NOT NULL,
        harness        TEXT NOT NULL,
        kind           TEXT NOT NULL,
        title          TEXT NOT NULL,
        narrative      TEXT NOT NULL,
        facts_json     TEXT NOT NULL DEFAULT '[]',
        files_json     TEXT NOT NULL DEFAULT '[]',
        verify_cmd     TEXT,
        raw_ref        TEXT,
        content_hash   TEXT NOT NULL,
        superseded_by  INTEGER REFERENCES observations(id),
        est_tokens     INTEGER NOT NULL DEFAULT 0,
        created_at     INTEGER NOT NULL,
        deleted_at     INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_obs_workspace_hash
        ON observations(workspace_path, content_hash);
      CREATE INDEX IF NOT EXISTS idx_obs_timeline
        ON observations(workspace_path, created_at DESC) WHERE deleted_at IS NULL;

      -- 5. Structured cross-harness handoff packets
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
    `);

    // 4. Full-text search index (observations_fts + triggers)
    if (this.fts5Mode === "native") {
      this.db.exec(FTS5_SCHEMA_SQL);
    } else if (this.fts5Mode === "sqlite3_cli") {
      this.execSqliteCli(FTS5_SCHEMA_SQL, false);
    } else {
      this.db.exec(SHADOW_FTS_SCHEMA_SQL);
    }
  }

  /**
   * Lists the 5 core tables present in the database.
   */
  listTables(): string[] {
    const rows = this.db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  /**
   * Upserts a live or parsed session snapshot.
   */
  upsertSession(
    snapshot: SessionSnapshot,
    cursor?: {
      byteOffset?: number;
      fileInode?: number | null;
      cumCache5m?: number;
      cumCache1h?: number;
    },
  ): void {
    const scrubbedReason = snapshot.loopSignal.reason
      ? scrubSecrets(snapshot.loopSignal.reason).sanitized
      : null;

    this.db
      .prepare(
        `
        INSERT INTO sessions (
          id, harness, native_session_id, workspace_path, git_branch, model, transcript_path,
          byte_offset, file_inode,
          active_input_tokens, active_output_tokens, context_window_size, usable_window_size,
          cum_input_tokens, cum_cache_create_5m, cum_cache_create_1h, cum_cache_read, cum_output_tokens, est_cost_usd,
          loop_risk, loop_reason, last_compact_at, status, started_at, last_activity_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(id) DO UPDATE SET
          workspace_path = excluded.workspace_path,
          git_branch = excluded.git_branch,
          model = excluded.model,
          transcript_path = excluded.transcript_path,
          byte_offset = excluded.byte_offset,
          file_inode = excluded.file_inode,
          active_input_tokens = excluded.active_input_tokens,
          active_output_tokens = excluded.active_output_tokens,
          context_window_size = excluded.context_window_size,
          usable_window_size = excluded.usable_window_size,
          cum_input_tokens = excluded.cum_input_tokens,
          cum_cache_create_5m = excluded.cum_cache_create_5m,
          cum_cache_create_1h = excluded.cum_cache_create_1h,
          cum_cache_read = excluded.cum_cache_read,
          cum_output_tokens = excluded.cum_output_tokens,
          est_cost_usd = excluded.est_cost_usd,
          loop_risk = excluded.loop_risk,
          loop_reason = excluded.loop_reason,
          last_compact_at = COALESCE(excluded.last_compact_at, sessions.last_compact_at),
          status = excluded.status,
          last_activity_at = excluded.last_activity_at
      `,
      )
      .run(
        snapshot.id,
        snapshot.harness,
        snapshot.nativeSessionId,
        snapshot.workspacePath,
        snapshot.gitBranch,
        snapshot.model,
        snapshot.transcriptPath,
        cursor?.byteOffset ?? 0,
        cursor?.fileInode ?? null,
        snapshot.activeInputTokens,
        snapshot.activeOutputTokens,
        snapshot.contextWindowSize,
        snapshot.usableWindowSize,
        snapshot.cumulativeInputTokens,
        cursor?.cumCache5m ?? snapshot.cumulativeCacheCreateTokens,
        cursor?.cumCache1h ?? 0,
        snapshot.cumulativeCacheReadTokens,
        snapshot.cumulativeOutputTokens,
        snapshot.estCostUsd,
        snapshot.loopSignal.risk,
        scrubbedReason,
        snapshot.justCompacted ? Date.now() : null,
        snapshot.isLive ? "active" : "idle",
        snapshot.lastActivityAt || Date.now(),
        snapshot.lastActivityAt || Date.now(),
      );
  }

  /**
   * Upserts a deduplicated streaming turn into `turn_usage` (Last-Write-Wins).
   */
  upsertTurnUsage(input: TurnUsageInput): void {
    this.db
      .prepare(
        `
        INSERT INTO turn_usage (
          session_id, dedup_key, is_sidechain, after_compact_seq, model,
          input_tokens, cache_create_5m, cache_create_1h, cache_read_tokens,
          output_tokens, cost_usd, stop_reason, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, dedup_key) DO UPDATE SET
          is_sidechain = excluded.is_sidechain,
          after_compact_seq = excluded.after_compact_seq,
          model = excluded.model,
          input_tokens = excluded.input_tokens,
          cache_create_5m = excluded.cache_create_5m,
          cache_create_1h = excluded.cache_create_1h,
          cache_read_tokens = excluded.cache_read_tokens,
          output_tokens = excluded.output_tokens,
          cost_usd = excluded.cost_usd,
          stop_reason = excluded.stop_reason,
          recorded_at = excluded.recorded_at
      `,
      )
      .run(
        input.sessionId,
        input.dedupKey,
        input.isSidechain ? 1 : 0,
        input.afterCompactSeq ?? 0,
        input.model ?? null,
        input.inputTokens,
        input.cacheCreate5m ?? 0,
        input.cacheCreate1h ?? 0,
        input.cacheReadTokens,
        input.outputTokens,
        input.costUsd ?? null,
        input.stopReason ?? null,
        input.recordedAt ?? Date.now(),
      );
  }

  /**
   * Fetches the latest stored session row matching sessionId or workspacePath.
   */
  getLatestSessionRow(filter?: {
    workspacePath?: string;
    sessionId?: string;
  }): Record<string, unknown> | null {
    if (filter?.sessionId) {
      const row = this.db
        .prepare(
          `SELECT * FROM sessions WHERE id = ? OR native_session_id = ? LIMIT 1`,
        )
        .get(filter.sessionId, filter.sessionId) as
        | Record<string, unknown>
        | undefined;
      return row ?? null;
    }
    if (filter?.workspacePath) {
      const row = this.db
        .prepare(
          `SELECT * FROM sessions WHERE workspace_path = ? ORDER BY last_activity_at DESC LIMIT 1`,
        )
        .get(filter.workspacePath) as Record<string, unknown> | undefined;
      if (row) return row;
    }
    const fallback = this.db
      .prepare(`SELECT * FROM sessions ORDER BY last_activity_at DESC LIMIT 1`)
      .get() as Record<string, unknown> | undefined;
    return fallback ?? null;
  }

  /**
   * Saves a scrubbed, hash-deduped, tombstone-safe observation.
   * NEVER revives a soft-deleted (`deleted_at IS NOT NULL`) observation unless `force === true`.
   */
  saveObservation(
    input: SaveObservationInput,
    options?: { force?: boolean },
  ): SaveObservationResult {
    const force = options?.force === true;

    const titleScrub = scrubSecrets(input.title.trim());
    const narrativeScrub = scrubSecrets(input.narrative.trim());
    const factsScrub = scrubStringArray(input.facts ?? []);
    const filesScrub = scrubStringArray(input.files ?? []);
    const verifyScrub = input.verifyCmd
      ? scrubSecrets(input.verifyCmd.trim())
      : { sanitized: "", count: 0, types: [] };

    const secretsMasked =
      titleScrub.count +
      narrativeScrub.count +
      factsScrub.count +
      filesScrub.count +
      verifyScrub.count;

    const contentHash = computeObservationHash({
      workspacePath: input.workspacePath,
      kind: input.kind,
      title: titleScrub.sanitized,
      narrative: narrativeScrub.sanitized,
    });

    const existing = this.db
      .prepare(
        `SELECT id, deleted_at FROM observations WHERE workspace_path = ? AND content_hash = ? LIMIT 1`,
      )
      .get(input.workspacePath, contentHash) as
      | { id: number; deleted_at: number | null }
      | undefined;

    const estTokens = countTokens(
      [
        titleScrub.sanitized,
        narrativeScrub.sanitized,
        factsScrub.sanitized.join("\n"),
        filesScrub.sanitized.join(", "),
        verifyScrub.sanitized,
      ]
        .filter(Boolean)
        .join("\n"),
    );

    const factsJson = JSON.stringify(factsScrub.sanitized);
    const filesJson = JSON.stringify(filesScrub.sanitized);
    const verifyVal = verifyScrub.sanitized || null;
    const rawRefVal = input.rawRef ?? null;
    const now = Date.now();

    if (existing) {
      if (existing.deleted_at !== null) {
        if (!force) {
          // Tombstone-safe: DO NOT revive deleted memory unless force === true
          return {
            id: Number(existing.id),
            contentHash,
            status: "tombstoned",
            secretsMasked,
          };
        }
        // Explicitly force-restored
        if (this.fts5Mode === "sqlite3_cli") {
          this.execSqliteCli(
            `UPDATE observations SET deleted_at = NULL, narrative = ${sqlLiteral(narrativeScrub.sanitized)}, facts_json = ${sqlLiteral(factsJson)}, files_json = ${sqlLiteral(filesJson)}, verify_cmd = ${sqlLiteral(verifyVal)}, raw_ref = ${sqlLiteral(rawRefVal)}, est_tokens = ${sqlLiteral(estTokens)}, created_at = ${sqlLiteral(now)} WHERE id = ${sqlLiteral(Number(existing.id))};`,
          );
        } else {
          this.db
            .prepare(
              `
              UPDATE observations
              SET deleted_at = NULL,
                  narrative = ?,
                  facts_json = ?,
                  files_json = ?,
                  verify_cmd = ?,
                  raw_ref = ?,
                  est_tokens = ?,
                  created_at = ?
              WHERE id = ?
            `,
            )
            .run(
              narrativeScrub.sanitized,
              factsJson,
              filesJson,
              verifyVal,
              rawRefVal,
              estTokens,
              now,
              existing.id,
            );
        }
        return {
          id: Number(existing.id),
          contentHash,
          status: "saved",
          secretsMasked,
        };
      }

      return {
        id: Number(existing.id),
        contentHash,
        status: "deduped",
        secretsMasked,
      };
    }

    // Ensure session_id foreign key only binds if session exists
    let safeSessionId: string | null = input.sessionId ?? null;
    if (safeSessionId) {
      const exists = this.db
        .prepare(`SELECT 1 FROM sessions WHERE id = ? LIMIT 1`)
        .get(safeSessionId);
      if (!exists) safeSessionId = null;
    }

    let insertedId: number;
    let supersededId: number | undefined;

    if (this.fts5Mode === "sqlite3_cli") {
      const rows = this.querySqliteCliJson<{ id: number }>(
        `
        INSERT INTO observations (
          session_id, workspace_path, harness, kind, title, narrative,
          facts_json, files_json, verify_cmd, raw_ref, content_hash,
          est_tokens, created_at, deleted_at
        ) VALUES (
          ${sqlLiteral(safeSessionId)},
          ${sqlLiteral(input.workspacePath)},
          ${sqlLiteral(input.harness)},
          ${sqlLiteral(input.kind)},
          ${sqlLiteral(titleScrub.sanitized)},
          ${sqlLiteral(narrativeScrub.sanitized)},
          ${sqlLiteral(factsJson)},
          ${sqlLiteral(filesJson)},
          ${sqlLiteral(verifyVal)},
          ${sqlLiteral(rawRefVal)},
          ${sqlLiteral(contentHash)},
          ${sqlLiteral(estTokens)},
          ${sqlLiteral(now)},
          NULL
        );
        SELECT last_insert_rowid() AS id;
      `,
      );
      insertedId = Number(rows[0]?.id ?? 0);

      if (typeof input.supersedesId === "number" && insertedId > 0) {
        const supRows = this.querySqliteCliJson<{ chg: number }>(
          `UPDATE observations SET superseded_by = ${sqlLiteral(insertedId)} WHERE id = ${sqlLiteral(input.supersedesId)}; SELECT changes() AS chg;`,
        );
        if (Number(supRows[0]?.chg ?? 0) > 0) {
          supersededId = input.supersedesId;
        }
      }
    } else {
      const res = this.db
        .prepare(
          `
          INSERT INTO observations (
            session_id, workspace_path, harness, kind, title, narrative,
            facts_json, files_json, verify_cmd, raw_ref, content_hash,
            est_tokens, created_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `,
        )
        .run(
          safeSessionId,
          input.workspacePath,
          input.harness,
          input.kind,
          titleScrub.sanitized,
          narrativeScrub.sanitized,
          factsJson,
          filesJson,
          verifyVal,
          rawRefVal,
          contentHash,
          estTokens,
          now,
        );
      insertedId = Number(res.lastInsertRowid);

      if (typeof input.supersedesId === "number") {
        const updateRes = this.db
          .prepare(`UPDATE observations SET superseded_by = ? WHERE id = ?`)
          .run(insertedId, input.supersedesId);
        if (Number(updateRes.changes) > 0) {
          supersededId = input.supersedesId;
        }
      }
    }

    return {
      id: insertedId,
      contentHash,
      status: "saved",
      supersededId,
      secretsMasked,
    };
  }

  /**
   * Soft-deletes an observation by setting `deleted_at` tombstone timestamp.
   */
  softDeleteObservation(id: number): boolean {
    const now = Date.now();
    if (this.fts5Mode === "sqlite3_cli") {
      const rows = this.querySqliteCliJson<{ chg: number }>(
        `UPDATE observations SET deleted_at = ${sqlLiteral(now)} WHERE id = ${sqlLiteral(id)} AND deleted_at IS NULL; SELECT changes() AS chg;`,
      );
      return Number(rows[0]?.chg ?? 0) > 0;
    }
    const res = this.db
      .prepare(
        `UPDATE observations SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(now, id);
    return Number(res.changes) > 0;
  }

  /**
   * Layer 1 Progressive Disclosure: fast FTS5 + filter search returning compact index items only.
   */
  searchObservations(params: {
    query: string;
    workspacePath?: string;
    kinds?: string[];
    filePath?: string;
    limit?: number;
  }): SearchObservationHit[] {
    const limit = Math.max(1, Math.min(25, params.limit ?? 10));
    const ftsQuery = buildSafeFtsQuery(params.query);

    let rows: Array<Record<string, unknown>> = [];

    if (ftsQuery && this.fts5Mode === "sqlite3_cli") {
      const conds: string[] = ["o.deleted_at IS NULL"];
      if (params.workspacePath) {
        conds.push(`o.workspace_path = ${sqlLiteral(params.workspacePath)}`);
      }
      if (params.kinds && params.kinds.length > 0) {
        conds.push(
          `o.kind IN (${params.kinds.map((k) => sqlLiteral(k)).join(", ")})`,
        );
      }
      if (params.filePath) {
        conds.push(`o.files_json LIKE ${sqlLiteral(`%${params.filePath}%`)}`);
      }
      const sql = `
        SELECT o.id, o.kind, o.title, o.narrative, o.files_json, o.harness, o.created_at, o.est_tokens
        FROM observations_fts f
        JOIN observations o ON o.id = f.rowid
        WHERE observations_fts MATCH ${sqlLiteral(ftsQuery)} AND ${conds.join(" AND ")}
        ORDER BY bm25(observations_fts), o.created_at DESC
        LIMIT ${limit};
      `;
      try {
        rows = this.querySqliteCliJson<Record<string, unknown>>(sql);
      } catch {
        rows = [];
      }
    } else if (ftsQuery && this.fts5Mode === "native") {
      const conditions: string[] = ["o.deleted_at IS NULL"];
      const args: Array<string | number> = [];
      if (params.workspacePath) {
        conditions.push("o.workspace_path = ?");
        args.push(params.workspacePath);
      }
      if (params.kinds && params.kinds.length > 0) {
        conditions.push(
          `o.kind IN (${params.kinds.map(() => "?").join(", ")})`,
        );
        args.push(...params.kinds);
      }
      if (params.filePath) {
        conditions.push("o.files_json LIKE ?");
        args.push(`%${params.filePath}%`);
      }

      try {
        rows = this.db
          .prepare(
            `
            SELECT o.id, o.kind, o.title, o.narrative, o.files_json, o.harness, o.created_at, o.est_tokens
            FROM observations_fts f
            JOIN observations o ON o.id = f.rowid
            WHERE observations_fts MATCH ? AND ${conditions.join(" AND ")}
            ORDER BY bm25(observations_fts), o.created_at DESC
            LIMIT ?
          `,
          )
          .all(ftsQuery, ...args, limit) as Array<Record<string, unknown>>;
      } catch {
        rows = [];
      }
    } else {
      // Empty query or shadow_fallback mode (:memory: without native FTS5)
      const conditions: string[] = ["o.deleted_at IS NULL"];
      const args: Array<string | number> = [];
      if (params.workspacePath) {
        conditions.push("o.workspace_path = ?");
        args.push(params.workspacePath);
      }
      if (params.kinds && params.kinds.length > 0) {
        conditions.push(
          `o.kind IN (${params.kinds.map(() => "?").join(", ")})`,
        );
        args.push(...params.kinds);
      }
      if (params.filePath) {
        conditions.push("o.files_json LIKE ?");
        args.push(`%${params.filePath}%`);
      }

      const terms = params.query
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 0);
      for (const term of terms) {
        conditions.push(
          "(o.title LIKE ? OR o.narrative LIKE ? OR o.facts_json LIKE ? OR o.files_json LIKE ?)",
        );
        const like = `%${term}%`;
        args.push(like, like, like, like);
      }

      rows = this.db
        .prepare(
          `
          SELECT o.id, o.kind, o.title, o.narrative, o.files_json, o.harness, o.created_at, o.est_tokens
          FROM observations o
          WHERE ${conditions.join(" AND ")}
          ORDER BY o.created_at DESC
          LIMIT ?
        `,
        )
        .all(...args, limit) as Array<Record<string, unknown>>;
    }

    return rows.map((row) => {
      const narrative = String(row.narrative ?? "");
      const snippet1Line = truncateToTokens(
        narrative.replace(/\s+/g, " ").trim(),
        24,
      );
      return {
        id: Number(row.id),
        kind: String(row.kind) as ObservationRecord["kind"],
        title: String(row.title ?? ""),
        filesTouched: parseJsonStringArray(row.files_json),
        harness: String(row.harness) as HarnessKind,
        createdAt: Number(row.created_at ?? 0),
        snippet1Line,
        estTokens: Number(row.est_tokens ?? 0),
      };
    });
  }

  /**
   * Layer 2 Progressive Disclosure: chronological neighbors around an anchor observation or session.
   */
  getTimeline(params: {
    anchorId?: number;
    sessionId?: string;
    workspacePath?: string;
    before?: number;
    after?: number;
  }): TimelineEntry[] {
    const beforeCount = Math.max(0, Math.min(25, params.before ?? 5));
    const afterCount = Math.max(0, Math.min(25, params.after ?? 5));

    if (typeof params.anchorId === "number") {
      const anchor = this.db
        .prepare(
          `SELECT id, workspace_path, kind, title, created_at FROM observations WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
        )
        .get(params.anchorId) as
        | {
            id: number;
            workspace_path: string;
            kind: string;
            title: string;
            created_at: number;
          }
        | undefined;

      if (!anchor) return [];

      const beforeRows = this.db
        .prepare(
          `
          SELECT id, kind, title, created_at
          FROM observations
          WHERE workspace_path = ? AND deleted_at IS NULL AND id < ?
          ORDER BY id DESC
          LIMIT ?
        `,
        )
        .all(anchor.workspace_path, anchor.id, beforeCount) as Array<{
        id: number;
        kind: string;
        title: string;
        created_at: number;
      }>;

      const afterRows = this.db
        .prepare(
          `
          SELECT id, kind, title, created_at
          FROM observations
          WHERE workspace_path = ? AND deleted_at IS NULL AND id > ?
          ORDER BY id ASC
          LIMIT ?
        `,
        )
        .all(anchor.workspace_path, anchor.id, afterCount) as Array<{
        id: number;
        kind: string;
        title: string;
        created_at: number;
      }>;

      const combined = [
        ...beforeRows.reverse(),
        {
          id: anchor.id,
          kind: anchor.kind,
          title: anchor.title,
          created_at: anchor.created_at,
        },
        ...afterRows,
      ];

      return combined.map((row, idx) => ({
        id: Number(row.id),
        seq: idx + 1,
        kind: row.kind as ObservationRecord["kind"],
        title: String(row.title),
        createdAt: Number(row.created_at),
      }));
    }

    const total = Math.max(1, beforeCount + afterCount + 1);
    const conditions: string[] = ["deleted_at IS NULL"];
    const args: Array<string | number> = [];

    if (params.sessionId) {
      conditions.push("session_id = ?");
      args.push(params.sessionId);
    }
    if (params.workspacePath) {
      conditions.push("workspace_path = ?");
      args.push(params.workspacePath);
    }

    const rows = this.db
      .prepare(
        `
        SELECT id, kind, title, created_at
        FROM observations
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `,
      )
      .all(...args, total) as Array<{
      id: number;
      kind: string;
      title: string;
      created_at: number;
    }>;

    return rows.reverse().map((row, idx) => ({
      id: Number(row.id),
      seq: idx + 1,
      kind: row.kind as ObservationRecord["kind"],
      title: String(row.title),
      createdAt: Number(row.created_at),
    }));
  }

  /**
   * Layer 3 Progressive Disclosure: batch-fetches full scrubbed observation payloads
   * for selected IDs only (capped at 10 IDs and maxTokens budget).
   */
  getObservationDetails(
    ids: number[],
    maxTokens = 3000,
  ): ObservationRecord[] {
    const cleanIds = ids
      .map((n) => Math.trunc(Number(n)))
      .filter((n) => Number.isFinite(n) && n > 0)
      .slice(0, 10);
    if (cleanIds.length === 0) return [];

    const placeholders = cleanIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `
        SELECT *
        FROM observations
        WHERE id IN (${placeholders}) AND deleted_at IS NULL
        ORDER BY id ASC
      `,
      )
      .all(...cleanIds) as Array<Record<string, unknown>>;

    const results: ObservationRecord[] = [];
    let tokenSum = 0;

    for (const row of rows) {
      const record: ObservationRecord = {
        id: Number(row.id),
        sessionId: row.session_id ? String(row.session_id) : null,
        workspacePath: String(row.workspace_path),
        harness: String(row.harness) as HarnessKind,
        kind: String(row.kind) as ObservationRecord["kind"],
        title: scrubSecrets(String(row.title ?? "")).sanitized,
        narrative: scrubSecrets(String(row.narrative ?? "")).sanitized,
        facts: scrubStringArray(parseJsonStringArray(row.facts_json)).sanitized,
        files: scrubStringArray(parseJsonStringArray(row.files_json)).sanitized,
        verifyCmd: row.verify_cmd
          ? scrubSecrets(String(row.verify_cmd)).sanitized
          : undefined,
        rawRef: row.raw_ref ? String(row.raw_ref) : undefined,
        contentHash: String(row.content_hash),
        supersededBy:
          row.superseded_by !== null && row.superseded_by !== undefined
            ? Number(row.superseded_by)
            : null,
        estTokens: Number(row.est_tokens ?? 0),
        createdAt: Number(row.created_at ?? 0),
        deletedAt: null,
      };

      const itemTokens = record.estTokens || countTokens(record.narrative);
      if (results.length > 0 && tokenSum + itemTokens > maxTokens) {
        break;
      }
      tokenSum += itemTokens;
      results.push(record);
    }

    return results;
  }

  /**
   * Persists a scrubbed structured handoff packet into `handoffs`.
   */
  saveHandoff(packet: HandoffPacket): HandoffPacket {
    const scrubbedGoal = scrubSecrets(packet.goal).sanitized;
    const scrubbedDone = scrubStringArray(packet.doneWithProof).sanitized;
    const scrubbedNext = scrubStringArray(packet.nextSteps).sanitized;
    const scrubbedDecisions = scrubStringArray(packet.decisions).sanitized;
    const scrubbedRuledOut = scrubStringArray(packet.ruledOut).sanitized;
    const scrubbedQuestions = scrubStringArray(packet.openQuestions).sanitized;
    const scrubbedFiles = scrubStringArray(packet.files).sanitized;
    const scrubbedVerify = scrubSecrets(packet.verifyCmd).sanitized;
    const scrubbedTail = packet.verbatimTail.map((t) => ({
      role: t.role,
      text: scrubSecrets(t.text).sanitized,
    }));
    const scrubbedMd = scrubSecrets(packet.renderedMd).sanitized;
    const estTokens = countTokens(scrubbedMd);

    let safeSessionId: string | null = packet.sourceSessionId || null;
    if (safeSessionId) {
      const exists = this.db
        .prepare(`SELECT 1 FROM sessions WHERE id = ? LIMIT 1`)
        .get(safeSessionId);
      if (!exists) safeSessionId = null;
    }

    this.db
      .prepare(
        `
        INSERT INTO handoffs (
          id, source_session_id, source_harness, workspace_path, git_branch, git_head_sha,
          goal, done_with_proof, next_steps, decisions_json, ruled_out_json, open_questions_json,
          files_json, verify_cmd, verbatim_tail_json, rendered_md, est_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      `,
      )
      .run(
        packet.id,
        safeSessionId,
        packet.sourceHarness,
        packet.workspacePath,
        packet.gitBranch,
        scrubbedGoal,
        JSON.stringify(scrubbedDone),
        JSON.stringify(scrubbedNext),
        JSON.stringify(scrubbedDecisions),
        JSON.stringify(scrubbedRuledOut),
        JSON.stringify(scrubbedQuestions),
        JSON.stringify(scrubbedFiles),
        scrubbedVerify,
        JSON.stringify(scrubbedTail),
        scrubbedMd,
        estTokens,
        packet.createdAt || Date.now(),
      );

    return {
      ...packet,
      goal: scrubbedGoal,
      doneWithProof: scrubbedDone,
      nextSteps: scrubbedNext,
      decisions: scrubbedDecisions,
      ruledOut: scrubbedRuledOut,
      openQuestions: scrubbedQuestions,
      files: scrubbedFiles,
      verifyCmd: scrubbedVerify,
      verbatimTail: scrubbedTail,
      renderedMd: scrubbedMd,
      estTokens,
    };
  }

  /**
   * Retrieves the latest handoff packet (or a specific handoff by ID).
   */
  getHandoff(params?: {
    workspacePath?: string;
    handoffId?: string;
  }): HandoffPacket | null {
    let row: Record<string, unknown> | undefined;
    if (params?.handoffId) {
      row = this.db
        .prepare(`SELECT * FROM handoffs WHERE id = ? LIMIT 1`)
        .get(params.handoffId) as Record<string, unknown> | undefined;
    } else if (params?.workspacePath) {
      row = this.db
        .prepare(
          `SELECT * FROM handoffs WHERE workspace_path = ? ORDER BY created_at DESC LIMIT 1`,
        )
        .get(params.workspacePath) as Record<string, unknown> | undefined;
      if (!row) {
        row = this.db
          .prepare(`SELECT * FROM handoffs ORDER BY created_at DESC LIMIT 1`)
          .get() as Record<string, unknown> | undefined;
      }
    } else {
      row = this.db
        .prepare(`SELECT * FROM handoffs ORDER BY created_at DESC LIMIT 1`)
        .get() as Record<string, unknown> | undefined;
    }

    if (!row) return null;

    let verbatimTail: Array<{ role: "user" | "assistant"; text: string }> = [];
    try {
      const parsedTail: unknown = JSON.parse(
        String(row.verbatim_tail_json ?? "[]"),
      );
      if (Array.isArray(parsedTail)) {
        verbatimTail = parsedTail.filter(
          (t): t is { role: "user" | "assistant"; text: string } =>
            Boolean(
              t &&
                typeof t === "object" &&
                ((t as Record<string, unknown>).role === "user" ||
                  (t as Record<string, unknown>).role === "assistant") &&
                typeof (t as Record<string, unknown>).text === "string",
            ),
        );
      }
    } catch {
      verbatimTail = [];
    }

    const estTokens = Number(row.est_tokens ?? 0);
    return {
      id: String(row.id),
      sourceSessionId: String(row.source_session_id ?? ""),
      sourceHarness: String(row.source_harness) as HarnessKind,
      targetHarness: "antigravity",
      workspacePath: String(row.workspace_path),
      gitBranch: String(row.git_branch ?? "main"),
      density: "balanced",
      goal: String(row.goal ?? ""),
      doneWithProof: parseJsonStringArray(row.done_with_proof),
      nextSteps: parseJsonStringArray(row.next_steps),
      decisions: parseJsonStringArray(row.decisions_json),
      ruledOut: parseJsonStringArray(row.ruled_out_json),
      openQuestions: parseJsonStringArray(row.open_questions_json),
      files: parseJsonStringArray(row.files_json),
      verifyCmd: String(row.verify_cmd ?? ""),
      verbatimTail,
      renderedMd: String(row.rendered_md ?? ""),
      estTokens,
      originalTokens: estTokens,
      reductionPct: 0,
      secretsMasked: 0,
      createdAt: Number(row.created_at ?? 0),
    };
  }

  /**
   * Lists compact summaries of stored handoff packets.
   */
  listHandoffs(workspacePath?: string, limit = 10): HandoffSummary[] {
    const rows = workspacePath
      ? (this.db
          .prepare(
            `SELECT id, source_harness, workspace_path, goal, est_tokens, created_at
             FROM handoffs WHERE workspace_path = ? ORDER BY created_at DESC LIMIT ?`,
          )
          .all(workspacePath, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT id, source_harness, workspace_path, goal, est_tokens, created_at
             FROM handoffs ORDER BY created_at DESC LIMIT ?`,
          )
          .all(limit) as Array<Record<string, unknown>>);

    return rows.map((row) => ({
      id: String(row.id),
      sourceHarness: String(row.source_harness) as HarnessKind,
      workspacePath: String(row.workspace_path),
      goal: String(row.goal),
      estTokens: Number(row.est_tokens ?? 0),
      createdAt: Number(row.created_at ?? 0),
    }));
  }

  markHandoffConsumed(id: string, harness: string): void {
    this.db
      .prepare(
        `UPDATE handoffs SET consumed_by_harness = ?, consumed_at = ? WHERE id = ?`,
      )
      .run(harness, Date.now(), id);
  }

  close(): void {
    this.db.close();
  }
}
