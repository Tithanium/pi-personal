import Database from "better-sqlite3";
import { load as loadVec } from "sqlite-vec";
import { statSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
const dir = join(process.env.USERPROFILE, ".pi", "rag");
const live = join(dir, "rag.db");
const out = join(dir, "rag.db.compacting");
if (existsSync(out)) rmSync(out);
const t0 = Date.now();
const db = new Database(live, { readonly: true });
db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
db.close();
const t1 = Date.now();
const c = new Database(out);
c.exec("PRAGMA auto_vacuum = INCREMENTAL");
c.exec("VACUUM");
c.exec("PRAGMA journal_mode = WAL");
const ic = Array.from(c.pragma("integrity_check")).map((r) => Object.values(r)[0]);
const auto = c.pragma("auto_vacuum", { simple: true });
const stats = {
  vacuumIntoMs: t1 - t0,
  compactMs: Date.now() - t1,
  size: statSync(out).size,
  integrity: ic,
  auto_vacuum: auto,
  freelist: c.pragma("freelist_count", { simple: true }),
  page_count: c.pragma("page_count", { simple: true }),
  files: c.prepare("SELECT count(*) c FROM files").get().c,
  chunks: c.prepare("SELECT count(*) c, sum(octet_length(chunk_content)) b FROM chunks").get(),
  fts: c.prepare("SELECT count(*) c FROM chunks_fts").get().c,
};
loadVec(c);
stats.vec = c.prepare("SELECT count(*) c FROM chunks_vec").get().c;
stats.vec_aligned = stats.vec === stats.chunks.c && stats.fts === stats.chunks.c;
stats.byTable = c.prepare("SELECT name, sum(pgsize) s FROM dbstat GROUP BY name ORDER BY s DESC LIMIT 9").all().map(r => `${r.name}=${(r.s/1048576).toFixed(1)}M`);
c.close();
console.log(JSON.stringify(stats, null, 1));
