import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { migrateIndexedFilePaths } from "../db.ts";

const mode = process.argv[2] ?? "dry";
const dump = join(process.env.USERPROFILE, ".pi", "rag", "mirror_html");
const dumpN = dump.replace(/\\/g, "/");
const live = join(process.env.USERPROFILE, ".pi", "rag", "rag.db");
const man = JSON.parse(readFileSync(join(dump, ".mirror-manifest"), "utf8"));
const sha = (u) => createHash("sha256").update(u).digest("hex") + ".html";

const db = new Database(live);
const rows = db.prepare("SELECT path FROM files WHERE substr(path, 1, ?) = ?").all(dumpN.length + 1, dumpN + "/");
const set = new Map(rows.map((r) => [r.path, true]));
const renames = [];
let alreadyAligned = 0, legacyPresent = 0, targetMissingInDb = 0;
for (const [url, e] of Object.entries(man.pages)) {
  if (!e || !e.file) continue;
  const legacyPath = dumpN + "/" + sha(url);
  const targetPath = dumpN + "/" + e.file;
  if (set.has(legacyPath)) { legacyPresent++; renames.push({ from: legacyPath, to: targetPath }); }
  else if (set.has(targetPath)) alreadyAligned++;
  else targetMissingInDb++;
}
console.log(JSON.stringify({ mode, manifestEntries: Object.keys(man.pages).length, dbRowsUnderDump: rows.length, legacyPresent, alreadyAligned, targetMissingInDb, toMove: renames.length }));
// safety gates for apply
if (mode === "apply") {
  if (renames.length < 2000 || renames.length > 2197) { console.log("REFUSED: unexpected rename count"); process.exit(2); }
  if ([...set.keys()].some((p) => p.includes("bad"))) {}
  const moved = migrateIndexedFilePaths(db, renames);
  console.log("moved files rows:", moved);
}
// verification (both modes)
const left = db.prepare("SELECT count(*) c FROM files WHERE substr(path, 1, ?) = ? AND path GLOB ?").get(dumpN.length + 1, dumpN + "/", dumpN + "/*[0-9a-f][0-9a-f][0-9a-f][0-9a-f]*").c;
const chunks = db.prepare("SELECT count(*) c FROM chunks").get().c;
const files = db.prepare("SELECT count(*) c FROM files").get().c;
const sample = db.prepare("SELECT path FROM files WHERE substr(path, 1, ?) = ? LIMIT 3").all(dumpN.length + 1, dumpN + "/").map((r) => r.path.split("/").pop());
const orphan = db.prepare("SELECT path FROM files WHERE substr(path, 1, ?) = ?").all(dumpN.length + 1, dumpN + "/").filter((r) => !existsSync(r.path)).length;
console.log(JSON.stringify({ remainingShaPaths: left, chunks, files, orphanPaths: orphan, sample }));
db.close();
