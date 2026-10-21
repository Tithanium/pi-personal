import Database from "better-sqlite3";
import { load as loadVec } from "sqlite-vec";
import { statSync, unlinkSync, existsSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const live = join(process.env.USERPROFILE, ".pi", "rag", "rag.db");
const probe = join(tmpdir(), `rag-probe-${Date.now()}.db`);
const sz = p => { try { return statSync(p).size } catch { return 0 } };
const db = new Database(live, { readonly: true });
db.exec(`VACUUM INTO '${probe.replace(/'/g,"''")}'`);
db.close();
console.log("live:", sz(live), "-> VACUUM INTO:", sz(probe));
const stats = f => {
  const d = new Database(f); loadVec(d);
  const rows = d.prepare("select name, sum(pgsize) s from dbstat group by name order by s desc limit 7").all();
  d.close();
  return rows.map(r => `${r.name}=${Math.round(r.s/1048576*10)/10}MB`).join(" ");
};
console.log("A) after VACUUM:", sz(probe), "|", stats(probe));
// clone #2: fts optimize + vacuum
const p2 = probe + ".p2"; copyFileSync(probe, p2);
{
  const d = new Database(p2); loadVec(d); d.pragma("journal_mode = WAL");
  d.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('optimize')");
  d.exec("VACUUM");
  d.close();
}
console.log("B) +fts optimize:", sz(p2), "|", stats(p2));
// clone #3 on top of p2: external-content FTS (the structural shrink)
const p3 = p2 + ".p3"; copyFileSync(p2, p3);
{
  const d = new Database(p3); loadVec(d); d.pragma("journal_mode = WAL");
  d.exec("DROP TABLE chunks_fts");
  d.exec("CREATE VIRTUAL TABLE chunks_fts USING fts5(chunk_content, path, content='chunks', content_rowid='rowid', tokenize='porter unicode61')");
  d.exec("INSERT INTO chunks_fts(rowid, chunk_content, path) SELECT rowid, chunk_content, file_path FROM chunks");
  d.close();
}
console.log("C) +external-content fts:", sz(p3), "|", stats(p3));
for (const p of [probe, p2, p3]) for (const s of ["", "-wal", "-shm"]) try { rmSync(p+s, {force:true}) } catch {}
