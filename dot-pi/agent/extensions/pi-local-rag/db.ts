import { existsSync, readFileSync, unlinkSync } from "node:fs";
import Database from "better-sqlite3";
import { load as loadVec } from "sqlite-vec";
import { getRagDir, dbFile, legacyIndexFile, ensureDir } from "./store.ts";
import { VECTOR_DIM } from "./constants.ts";

export interface Chunk {
  id: string;
  file: string;
  content: string;
  lineStart: number;
  lineEnd: number;
  hash: string;
  indexed: string;
  tokens: number;
  vector?: number[];
}

export interface IndexMeta {
  chunks: Chunk[];
  files: Record<string, { hash: string; chunks: number; indexed: string; size: number; embedded?: boolean }>;
  lastBuild: string;
  embeddingModel?: string;
}

export interface IndexStats {
  totalChunks: number;
  totalFiles: number;
  totalTokens: number;
  embeddedCount: number;
  lastBuild: string;
  embeddingModel: string;
}

export function openDb(ragDir?: string): Database.Database {
  const dir = ragDir ?? getRagDir();
  ensureDir(dir);
  const path = dbFile(dir);
  let db: Database.Database;
  try {
    db = new Database(path);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === "ENOENT") {
      throw new Error(
        `[pi-local-rag] cannot open ${path} (file not found) — the index reference may be mid-swap of a background index build; retry in a second.`,
      );
    }
    throw err;
  }
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  loadVec(db);
  initSchema(db);

  const legacyPath = legacyIndexFile(dir);
  if (existsSync(legacyPath)) {
    const chunkCount = db.prepare("SELECT COUNT(*) as c FROM chunks").get() as { c: number };
    if (chunkCount.c === 0) {
      migrateFromJson(db, legacyPath);
    }
  }

  migratePathSpelling(db);

  return db;
}

/**
 * One-time migration: normalize Windows backslash paths to forward slashes
 * (the index's stable path identity). Skipped when the store already holds two
 * spellings of the same path (would violate the PRIMARY KEY) — such a store
 * converges via `/rag rebuild --force`.
 */
function migratePathSpelling(db: Database.Database): void {
  try {
    const hasBackslash = db.prepare("SELECT 1 AS x FROM files WHERE instr(path, '\\') > 0 LIMIT 1").get();
    if (!hasBackslash) return;
    const dups = (db.prepare(
      "SELECT COUNT(*) AS c FROM files a JOIN files b ON a.rowid < b.rowid AND replace(a.path, '\\', '/') = replace(b.path, '\\', '/')",
    ).get() as { c: number }).c;
    if (dups > 0) return;
    db.exec(`
      UPDATE files SET path = replace(path, '\\', '/') WHERE instr(path, '\\') > 0;
      UPDATE chunks SET file_path = replace(file_path, '\\', '/') WHERE instr(file_path, '\\') > 0;
      UPDATE chunks_fts SET file_path = replace(file_path, '\\', '/') WHERE instr(file_path, '\\') > 0;
    `);
  } catch {
    /* best-effort — never block opening the index */
  }
}

/**
 * ONE-transaction rename of indexed paths — the DB half of the mirror dump's
 * one-shot legacy-dump migration in mirror.ts (opaque 64-hex filenames →
 * readable `host__path~…` names).
 *
 * For every `{ from, to }` pair the SAME transaction rewrites the three
 * path-bearing stores:
 *   1. `files.path` FIRST (PRIMARY KEY — a `to` row that already exists throws
 *      and rolls the WHOLE batch back, so a half-applied migration is
 *      impossible);
 *   2. `chunks_fts.file_path` while the `chunks` rows still carry `from` —
 *      matched through `rowid IN (SELECT rowid FROM chunks …)`; chunks_fts
 *      has no update trigger (only chunks_ai/chunks_ad), so the FTS column
 *      must be rewritten by hand exactly like migratePathSpelling does;
 *   3. `chunks.file_path` last.
 *
 * Deliberately UNTOUCHED: `chunks.id` (it embeds a digest of the OLD path but
 * is only a unique key — deletes/joins go through file_path, vectors through
 * rowid), `chunk_content`, `chunk_hash`, `chunks_vec` — never any content or
 * vector work, i.e. no re-embedding, ever.
 *
 * Returns how many `files` rows moved (pairs whose path existed in `files`);
 * throws — with SQLite having rolled everything back — on any constraint
 * violation. Callers (mirror.ts) wrap this in their own try/catch: a failure
 * must never break the build it runs inside.
 */
export function migrateIndexedFilePaths(
  db: Database.Database,
  renames: ReadonlyArray<{ from: string; to: string }>,
): number {
  if (renames.length === 0) return 0;
  const updFts = db.prepare(
    "UPDATE chunks_fts SET file_path = ? WHERE rowid IN (SELECT rowid FROM chunks WHERE file_path = ?)",
  );
  const updChunks = db.prepare("UPDATE chunks SET file_path = ? WHERE file_path = ?");
  const updFiles = db.prepare("UPDATE files SET path = ? WHERE path = ?");
  const run = db.transaction((pairs: ReadonlyArray<{ from: string; to: string }>) => {
    let moved = 0;
    for (const p of pairs) {
      moved += updFiles.run(p.to, p.from).changes; // PK conflict here → full rollback
      updFts.run(p.to, p.from);
      updChunks.run(p.to, p.from);
    }
    return moved;
  });
  return run(renames);
}

export function getDb(): Database.Database {
  return openDb();
}

export function initSchema(db: Database.Database) {
  db.exec(`DROP TRIGGER IF EXISTS chunks_ai; DROP TRIGGER IF EXISTS chunks_ad;`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id          TEXT PRIMARY KEY,
      file_path   TEXT NOT NULL,
      chunk_content TEXT NOT NULL,
      line_start  INTEGER NOT NULL,
      line_end    INTEGER NOT NULL,
      chunk_hash  TEXT NOT NULL,
      indexed_at  TEXT NOT NULL,
      tokens      INTEGER NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      chunk_content,
      file_path,
      content_rowid=rowid
    );

    CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts(rowid, chunk_content, file_path)
      VALUES (new.rowid, new.chunk_content, new.file_path);
    END;

    CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
      DELETE FROM chunks_fts WHERE rowid = old.rowid;
    END;

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
      embedding float[${VECTOR_DIM}]
    );

    CREATE TABLE IF NOT EXISTS files (
      path      TEXT PRIMARY KEY,
      hash      TEXT NOT NULL,
      chunks    INTEGER NOT NULL,
      indexed   TEXT NOT NULL,
      size      INTEGER NOT NULL,
      embedded  INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function migrateFromJson(db: Database.Database, jsonPath: string): void {
  let data: IndexMeta;
  try {
    data = JSON.parse(readFileSync(jsonPath, "utf-8"));
  } catch { return; }

  if (!data.chunks || data.chunks.length === 0) {
    try { unlinkSync(jsonPath); } catch {}
    return;
  }

  const tx = db.transaction(() => {
    const insChunk = db.prepare(`
      INSERT INTO chunks(id, file_path, chunk_content, line_start, line_end, chunk_hash, indexed_at, tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insVec = db.prepare("INSERT INTO chunks_vec(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)");
    const insFile = db.prepare(`
      INSERT OR REPLACE INTO files(path, hash, chunks, indexed, size, embedded)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    for (const c of data.chunks) {
      const chunkResult = insChunk.run(c.id, c.file, c.content, c.lineStart, c.lineEnd, c.hash, c.indexed, c.tokens);
      if (c.vector && c.vector.length === VECTOR_DIM) {
        insVec.run(Number(chunkResult.lastInsertRowid), float32ToBuffer(c.vector));
      }
    }

    for (const [fp, info] of Object.entries(data.files || {})) {
      insFile.run(fp, info.hash, info.chunks, info.indexed, info.size, info.embedded ? 1 : 0);
    }

    if (data.lastBuild) {
      db.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('last_build', ?)").run(data.lastBuild);
    }
    if (data.embeddingModel) {
      db.prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('embedding_model', ?)").run(data.embeddingModel);
    }
  });

  tx();
  try { unlinkSync(jsonPath); } catch {}
}

export function float32ToBuffer(arr: number[]): Buffer {
  const f = new Float32Array(arr);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

export function getIndexStats(db: Database.Database): IndexStats {
  const chunkRow = db.prepare(`
    SELECT COUNT(*) as totalChunks,
           COALESCE(SUM(tokens), 0) as totalTokens
    FROM chunks
  `).get() as { totalChunks: number; totalTokens: number };

  const fileRow = db.prepare("SELECT COUNT(*) as totalFiles FROM files").get() as { totalFiles: number };
  const vecRow = db.prepare("SELECT COUNT(*) as embeddedCount FROM chunks_vec").get() as { embeddedCount: number };
  const lastBuild = db.prepare("SELECT value FROM metadata WHERE key = 'last_build'").get() as { value?: string } | undefined;
  const embeddingModel = db.prepare("SELECT value FROM metadata WHERE key = 'embedding_model'").get() as { value?: string } | undefined;

  return {
    totalChunks: chunkRow.totalChunks,
    totalFiles: fileRow.totalFiles,
    totalTokens: chunkRow.totalTokens,
    embeddedCount: vecRow.embeddedCount,
    lastBuild: lastBuild?.value ?? "",
    embeddingModel: embeddingModel?.value ?? "",
  };
}

/** No-op shim — JSON-era callers (and tests) compile against this. SQLite
 *  writes are committed by indexFiles' transactions; there is no separate
 *  save step. Kept on the public surface to avoid breaking external imports. */
export function saveIndex(_index: IndexMeta) { /* writes are transactional in indexFiles */ }

export function loadIndex(): IndexMeta {
  const db = getDb();
  try {
    const chunks = db.prepare(`
      SELECT c.id, c.file_path as file, c.chunk_content as content,
             c.line_start as lineStart, c.line_end as lineEnd,
             c.chunk_hash as hash, c.indexed_at as indexed, c.tokens
      FROM chunks c
    `).all() as Chunk[];

    const filesRaw = db.prepare("SELECT * FROM files").all() as Array<{
      path: string; hash: string; chunks: number; indexed: string; size: number; embedded: number;
    }>;
    const files: IndexMeta["files"] = {};
    for (const f of filesRaw) {
      files[f.path] = { hash: f.hash, chunks: f.chunks, indexed: f.indexed, size: f.size, embedded: !!f.embedded };
    }

    const lastBuild = db.prepare("SELECT value FROM metadata WHERE key = 'last_build'").get() as { value?: string } | undefined;
    const embeddingModel = db.prepare("SELECT value FROM metadata WHERE key = 'embedding_model'").get() as { value?: string } | undefined;

    return {
      chunks, files,
      lastBuild: lastBuild?.value ?? "",
      embeddingModel: embeddingModel?.value,
    };
  } finally {
    db.close();
  }
}
