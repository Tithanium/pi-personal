import { join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const DB = require("better-sqlite3");
const file = join(process.env.USERPROFILE, ".pi", "rag", "rag.db");
const db = new DB(file, { readonly: true });
const tables = db.prepare("select name from sqlite_master where type='table'").all().map(r => r.name);
console.log("tables:", tables.join(", "));
for (const t of tables) {
  try {
    const c = db.prepare(`select count(*) c from "${t}"`).get().c;
    console.log(`  ${t}: ${c}`);
  } catch (e) { console.log(`  ${t}: err ${e.message}`); }
}
try {
  const meta = db.prepare("select * from index_meta").all();
  console.log("index_meta:", JSON.stringify(meta).slice(0, 600));
} catch (e) { console.log("index_meta n/a:", e.message); }
try {
  const rows = db.prepare("select key, value from meta").all();
  console.log("meta:", JSON.stringify(rows).slice(0, 600));
} catch {}
try {
  console.log("distinct files:", db.prepare("select count(distinct file_path) c from chunks").get().c);
} catch (e) { console.log("distinct err", e.message); }
try {
  const r = db.prepare("select max(created_at) m, min(created_at) n from chunks").get();
  console.log("chunk created_at range:", JSON.stringify(r));
} catch (e) { console.log("created_at n/a", e.message); }
db.close();
