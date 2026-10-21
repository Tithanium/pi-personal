// Replicates build.ts step 2 (copyExisting) into a TEMP secondary, times it, cleans up.
import { performance } from "node:perf_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, unlinkSync } from "node:fs";
import Database from "better-sqlite3";
import { load as loadVec } from "sqlite-vec";
import { fileURLToPath } from "node:url";
const { initSchema } = await import("../db.ts");
const live = join(process.env.USERPROFILE, ".pi", "rag", "rag.db");
const secondary = join(tmpdir(), `rag-copy-timing-${Date.now()}.db`);
const t0 = performance.now();
const newDb = new Database(secondary);
newDb.pragma("journal_mode = WAL");
loadVec(newDb);
initSchema(newDb);
const tInit = performance.now();
const quoted = `'${live.replace(/'/g, "''")}'`;
newDb.exec(`ATTACH DATABASE ${quoted} AS oldsrc`);
newDb.transaction(() => {
  newDb.exec(`INSERT INTO chunks(rowid, id, file_path, chunk_content, line_start, line_end, chunk_hash, indexed_at, tokens)
    SELECT rowid, id, replace(file_path,'\\','/'), chunk_content, line_start, line_end, chunk_hash, indexed_at, tokens FROM oldsrc.chunks ORDER BY rowid`);
  newDb.exec(`INSERT INTO chunks_vec(rowid, embedding) SELECT rowid, embedding FROM oldsrc.chunks_vec`);
  newDb.exec(`INSERT OR REPLACE INTO files(path,hash,chunks,indexed,size,embedded) SELECT replace(path,'\\','/'),hash,chunks,indexed,size,embedded FROM oldsrc.files`);
  newDb.exec(`INSERT OR REPLACE INTO metadata(key,value) SELECT key,value FROM oldsrc.metadata`);
})();
const tCopy = performance.now();
newDb.exec("DETACH DATABASE oldsrc");
newDb.pragma("wal_checkpoint(TRUNCATE)");
newDb.close();
const tEnd = performance.now();
const size = existsSync(secondary) ? (await import("node:fs")).statSync(secondary).size : 0;
console.log(JSON.stringify({ initMs: Math.round(tInit - t0), copyMs: Math.round(tCopy - tInit), checkpointCloseMs: Math.round(tEnd - tCopy), totalMs: Math.round(tEnd - t0), tempBytes: size }));
for (const s of ["", "-wal", "-shm"]) { try { if (existsSync(secondary + s)) unlinkSync(secondary + s); } catch {} }
