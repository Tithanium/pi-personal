import Database from "better-sqlite3";
import { load as loadVec } from "sqlite-vec";
import { join } from "node:path";
const live = join(process.env.USERPROFILE, ".pi", "rag", "rag.db");
const db = new Database(live, { readonly: true }); loadVec(db);
const a = db.prepare(`SELECT count(*) n,
  sum(length(chunk_content)) txt, avg(length(chunk_content)) avgTxt, max(length(chunk_content)) maxTxt,
  sum(length(id)) ids, sum(length(file_path)) paths, sum(length(chunk_hash)) hashes, sum(length(indexed_at)) dates,
  sum(tokens) toks FROM chunks`).get();
console.log("payload:", JSON.stringify(a));
const byRoot = db.prepare(`SELECT
  CASE WHEN file_path LIKE '%mirror_html/%' THEN 'mirror_html'
       WHEN file_path LIKE '%fedoo%' THEN 'fedoo-docs'
       WHEN file_path LIKE '%ANSYS%' OR file_path LIKE '%ansys%' THEN 'ansys'
       ELSE 'other' END src,
  count(*) n, sum(length(chunk_content)) bytes FROM chunks GROUP BY src ORDER BY bytes DESC`).all();
console.log("by source:", JSON.stringify(byRoot));
const top = db.prepare(`SELECT file_path, count(*) n, sum(length(chunk_content)) b FROM chunks GROUP BY file_path ORDER BY b DESC LIMIT 8`).all();
console.log("top files:", JSON.stringify(top.map(t => [t.file_path.slice(-70), t.n, Math.round(t.b/1024)+"KB"])));
// column usage: is chunk_hash/id actually consumed anywhere? (info only)
const fts = db.prepare("SELECT sum(pgsize) FROM dbstat WHERE name LIKE 'chunks_fts%'").get();
console.log("fts total (content+idx):", Math.round(Object.values(fts)[0]/1048576), "MB");
db.close();

