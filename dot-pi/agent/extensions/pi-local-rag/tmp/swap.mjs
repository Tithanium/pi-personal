import Database from "better-sqlite3";
import { load as loadVec } from "sqlite-vec";
import { statSync, existsSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
const dir = join(process.env.USERPROFILE, ".pi", "rag");
const live = join(dir, "rag.db");
const out = join(dir, "rag.db.compacting");
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const bak = join(dir, `rag.db.bak_phasec-${stamp}`);
const step = (s) => console.log(`[step] ${s}`);

// ── 1. FTS rebuild + optimize + final VACUUM inside the CANDIDATE only ──
step("fts rebuild/optimize/vacuum in candidate");
const c = new Database(out);
try { c.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')"); } catch (e) { console.log("rebuild failed (non-fatal):", e.message); }
try { c.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('optimize')"); } catch (e) { console.log("optimize failed (non-fatal):", e.message); }
c.exec("VACUUM");
const ic = Array.from(c.pragma("integrity_check")).map(r => Object.values(r)[0]);
const counts = {
  files: c.prepare("SELECT count(*) c FROM files").get().c,
  chunks: c.prepare("SELECT count(*) c FROM chunks").get().c,
  fts: c.prepare("SELECT count(*) c FROM chunks_fts").get().c,
  ftsHits: (() => { try { return c.prepare("SELECT count(*) c FROM chunks_fts WHERE chunks_fts MATCH 'elasticity'").get().c } catch { return -1 } })(),
};
loadVec(c);
counts.vec = c.prepare("SELECT count(*) c FROM chunks_vec").get().c;
const auto = c.pragma("auto_vacuum", { simple: true });
const sizeC = statSync(out).size;
const byTable = c.prepare("SELECT name, sum(pgsize) s FROM dbstat GROUP BY name ORDER BY s DESC LIMIT 8").all().map(r => `${r.name}=${(r.s/1048576).toFixed(1)}M`);
c.close();
step(`candidate: ${sizeC} bytes, integrity=${ic}, auto=${auto}`);
console.log(JSON.stringify({ counts, byTable }));

// ── 2. gates before touching live ──
const ok = ic[0] === "ok" && auto === 2 && counts.chunks === 25292 && counts.fts === counts.chunks && counts.vec === counts.chunks && counts.ftsHits > 0 && counts.files === 5434;
if (!ok || !existsSync(live)) { console.log("GATE FAILED — live store NOT touched:", JSON.stringify({ ok, live: existsSync(live) })); process.exit(3); }

// ── 3. atomic swap with retries + rollback ──
step("swap: rename live -> bak");
let renamed = false;
for (let i = 0; i < 30 && !renamed; i++) {
  try { renameSync(live, bak); renamed = true; } catch (e) { await new Promise(r => setTimeout(r, 200)); }
}
if (!renamed) { console.log("SWAP ABORTED: live locked, candidate kept at", out); process.exit(4); }
for (const p of [live + "-wal", live + "-shm"]) try { if (existsSync(p)) unlinkSync(p); } catch {}
step("swap: rename candidate -> live");
let placed = false;
for (let i = 0; i < 30 && !placed; i++) {
  try { renameSync(out, live); placed = true; } catch (e) { await new Promise(r => setTimeout(r, 200)); }
}
if (!placed) { // rollback
  try { renameSync(bak, live); console.log("ROLLBACK: original restored"); } catch (e2) { console.log("DUAL-FAILURE: bak at", bak, e2.message); }
  process.exit(5);
}

// ── 4. verify live ──
step("verify live");
const v = new Database(live);
v.exec("PRAGMA journal_mode = WAL");
const vic = Array.from(v.pragma("integrity_check")).map(r => Object.values(r)[0]);
const res = {
  size: statSync(live).size,
  integrity: vic,
  auto_vacuum: v.pragma("auto_vacuum", { simple: true }),
  journal: v.pragma("journal_mode", { simple: true }),
  freelist: v.pragma("freelist_count", { simple: true }),
  pages: v.pragma("page_count", { simple: true }),
  files: v.prepare("SELECT count(*) c FROM files").get().c,
  chunks: v.prepare("SELECT count(*) c, sum(octet_length(chunk_content)) b FROM chunks").get(),
  fts: v.prepare("SELECT count(*) c FROM chunks_fts").get().c,
};
loadVec(res.journal ? v : v); res.vec = v.prepare("SELECT count(*) c FROM chunks_vec").get().c;
res.byTable = v.prepare("SELECT name, sum(pgsize) s FROM dbstat GROUP BY name ORDER BY s DESC LIMIT 8").all().map(r => `${r.name}=${(r.s/1048576).toFixed(1)}M`);
v.close();
console.log("FINAL:", JSON.stringify(res, null, 1));
console.log("BAK kept:", bak, statSync(bak).size);
