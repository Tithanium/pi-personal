import Database from "better-sqlite3";
import { join } from "node:path";
import { readFileSync, existsSync } from "node:fs";
const db = new Database(join(process.env.USERPROFILE, ".pi", "rag", "rag.db"), { readonly: true });
let rows = 0, bytes = 0, nuls = 0;
const samples = [];
for (const r of db.prepare("SELECT file_path f, chunk_content c, line_start s FROM chunks WHERE instr(chunk_content, char(0)) > 0").iterate()) {
  const b = Buffer.from(r.c, "utf8");
  let n = 0; for (const x of b) if (x === 0) n++;
  rows++; bytes += b.length; nuls += n;
  if (samples.length < 6) samples.push({ file: r.f.split("/").slice(-2).join("/"), line: r.s, kb: Math.round(b.length/1024), nulPct: Math.round(100*n/b.length) });
}
console.log("NUL rows:", rows, "bytes:", bytes, "nul bytes:", nuls, `(${Math.round(100*nuls/bytes)}%)`);
console.log("samples:", JSON.stringify(samples, null, 1));
// by source
const bysrc = db.prepare(`SELECT CASE WHEN file_path LIKE '%mirror_html/%' THEN 'mirror' WHEN file_path LIKE '%fedoo%' THEN 'fedoo' ELSE 'ansys' END src, count(*) n, sum(octet_length(chunk_content)) b FROM chunks WHERE instr(chunk_content, char(0)) > 0 GROUP BY src`).all();
console.log("by source:", JSON.stringify(bysrc));
// distinct files affected
const f = db.prepare(`SELECT count(DISTINCT file_path) c FROM chunks WHERE instr(chunk_content, char(0)) > 0`).get();
console.log("distinct files affected:", f.c);
db.close();
// check on-disk encoding of one sample
const samplePath = "C:/Users/connessn/Datas/02_RECHERCHE/00_Biblio/Doc_tech_ANSYS/Exemples_ANSYS/td-27/Hot_Rolling_Model.rst";
if (existsSync(samplePath)) {
  const raw = readFileSync(samplePath);
  console.log("on-disk first 40 bytes:", JSON.stringify(raw.subarray(0,40).toString("latin1")), "| size:", raw.length, "| NULs in file:", raw.filter(x=>x===0).length, "| utf8 len:", Buffer.byteLength(readFileSync(samplePath,"utf8")));
}
