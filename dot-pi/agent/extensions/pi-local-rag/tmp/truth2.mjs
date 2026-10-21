import Database from "better-sqlite3";
import { join } from "node:path";
const live = join(process.env.USERPROFILE, ".pi", "rag", "rag.db");
const db = new Database(live, { readonly: true });
console.log("schema:", db.prepare("SELECT sql FROM sqlite_master WHERE name='chunks'").get().sql.replace(/\s+/g," "));
console.log("agg:", JSON.stringify(db.prepare(`SELECT count(*) rows,
  sum(length(chunk_content)) chars, sum(octet_length(chunk_content)) oct, sum(length(file_path)) fp FROM chunks`).get()));
let jsBytes = 0, jsRows = 0, maxlen = 0;
for (const r of db.prepare("SELECT chunk_content AS c, file_path AS p, id AS i FROM chunks") .iterate()) {
  jsRows++;
  jsBytes += Buffer.byteLength(r.c ?? "", "utf8") + Buffer.byteLength(r.p ?? "") + Buffer.byteLength(r.i ?? "");
  if (Buffer.byteLength(r.c ?? "") > maxlen) maxlen = Buffer.byteLength(r.c ?? "");
}
console.log("JS-actual bytes of content+path+id:", jsBytes, "rows:", jsRows, "max content bytes:", maxlen);
db.close();
