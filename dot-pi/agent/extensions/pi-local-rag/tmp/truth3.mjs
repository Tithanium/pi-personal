import Database from "better-sqlite3";
import { join } from "node:path";
const db = new Database(join(process.env.USERPROFILE, ".pi", "rag", "rag.db"), { readonly: true });
const r = db.prepare(`SELECT count(*) rows,
  sum(case when octet_length(chunk_content) > 2*length(chunk_content) then 1 else 0 end) weirdRows,
  sum(case when octet_length(chunk_content) > 2*length(chunk_content) then octet_length(chunk_content) else 0 end) weirdBytes,
  sum(octet_length(chunk_content)) allBytes FROM chunks`).get();
console.log("A", JSON.stringify(r));
const dist = db.prepare(`SELECT
  sum(case when octet_length(chunk_content) <= length(chunk_content)*1.2 then 1 else 0 end) normal,
  sum(case when octet_length(chunk_content) <= length(chunk_content)*1.2 then octet_length(chunk_content) else 0 end) normalBytes,
  sum(case when octet_length(chunk_content) > length(chunk_content)*3 then 1 else 0 end) lopsided,
  sum(case when octet_length(chunk_content) > length(chunk_content)*3 then octet_length(chunk_content) else 0 end) lopsidedBytes
  FROM chunks`).get();
console.log("B", JSON.stringify(dist));
const row = db.prepare(`SELECT file_path, length(chunk_content) l, octet_length(chunk_content) o,
  substr(chunk_content,1,60) s FROM chunks WHERE octet_length(chunk_content) > 3*length(chunk_content) LIMIT 1`).get();
console.log("C", JSON.stringify({file: row.file_path.slice(-60), len: row.l, oct: row.o, head: JSON.stringify(row.s)}));
const nul = db.prepare(`SELECT length(chunk_content) - length(replace(chunk_content, char(0), '')) nuls, file_path FROM chunks WHERE octet_length(chunk_content) > 3*length(chunk_content) LIMIT 1`).get();
console.log("D", JSON.stringify(nul));
const nulStat = db.prepare(`SELECT count(*) rowsWithNul FROM chunks WHERE instr(chunk_content, char(0)) > 0`).get();
console.log("E", JSON.stringify(nulStat));
db.close();
