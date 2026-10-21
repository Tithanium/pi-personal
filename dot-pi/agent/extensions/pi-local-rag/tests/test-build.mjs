// test-build.mjs — module-level tests for buildAndSwapIndex (in place, one transaction per build).
// Uses an isolated store: PI_RAG_DIR -> rag_bg_test/rag (never touches the real index).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = "C:/Users/connessn/rag_bg_test";
process.env.PI_RAG_DIR = path.join(ROOT, "rag").replace(/\\/g, "/");
const DOCS = path.join(ROOT, "docs");
const RAG = process.env.PI_RAG_DIR;

let passed = 0, failed = 0;
function ok(name, cond, extra = "") {
  if (cond) { passed++; console.log(`PASS [${name}] ${extra}`); }
  else { failed++; console.error(`FAIL [${name}] ${extra}`); }
}
function countSecondary(dir) {
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter(f => f.startsWith("rag.db.build-") || /^rag\.db\.old-/.test(f)).length;
}

// ── fixtures ──
fs.mkdirSync(DOCS, { recursive: true });
const A = path.join(DOCS, "alpha.md").replace(/\\/g, "/");
const B = path.join(DOCS, "beta.md").replace(/\\/g, "/");
const C = path.join(DOCS, "gamma.md").replace(/\\/g, "/");
const D = path.join(DOCS, "delta.md").replace(/\\/g, "/");
fs.writeFileSync(A, "# Alpha doc\n\nThe quick brown fox jumps over the lazy dog. Alpine skiing in the mountains is wonderful.\n".repeat(4));
fs.writeFileSync(B, "# Beta doc\n\nQuantum entanglement allows particles to share states across distances. Blockchain consensus protocols.\n".repeat(4));
fs.writeFileSync(C, "# Gamma doc\n\nPhotovoltaic cells convert sunlight into electricity. Wind turbines generate renewable power.\n".repeat(4));
fs.writeFileSync(D, "# Delta doc\n\nRecursive routines call themselves and branching logic evaluates symbolic expressions until convergence.\n".repeat(4));

const jitiMod = await import("file:///C:/Users/connessn/.pi/agent/extensions/pi-local-rag/node_modules/jiti/lib/jiti.mjs");
const createJiti = jitiMod.default ?? jitiMod.createJiti;
const jiti = createJiti(import.meta.url);
const build = await jiti.import("C:/Users/connessn/.pi/agent/extensions/pi-local-rag/build.ts", { default: false, try: false });
const dbmod = await jiti.import("C:/Users/connessn/.pi/agent/extensions/pi-local-rag/db.ts", { default: false, try: false });

// fresh store
fs.rmSync(RAG, { recursive: true, force: true });
fs.mkdirSync(RAG, { recursive: true });

// ── T1: initial build (no live DB yet) ──
{
  const t0 = Date.now();
  const r = await build.buildAndSwapIndex({ paths: [A, B], copyExisting: true, progress: {} });
  const db = dbmod.openDb(RAG);
  const files = db.prepare("SELECT COUNT(*) c FROM files").get().c;
  const chunks = db.prepare("SELECT COUNT(*) c FROM chunks").get().c;
  const vec = db.prepare("SELECT COUNT(*) c FROM chunks_vec").get().c;
  const lastBuild = db.prepare("SELECT value FROM metadata WHERE key='last_build'").get()?.value;
  db.close();
  ok("T1 initial build", r.copied === 0 && r.pruned === 0 && r.indexed === 2 && files === 2 && chunks > 0 && vec === chunks && !!lastBuild,
    `indexed=${r.indexed} pruned=${r.pruned} files=${files} chunks=${chunks} vec=${vec} in ${Date.now() - t0}ms`);
  ok("T1 no leftovers", countSecondary(RAG) === 0, `secondary=${countSecondary(RAG)}`);
}

// ── T2: no-op build (empty paths) — in-place data completely untouched ──
{
  const db = dbmod.openDb(RAG);
  const before = { chunks: db.prepare("SELECT COUNT(*) c FROM chunks").get().c, vec: db.prepare("SELECT COUNT(*) c FROM chunks_vec").get().c };
  db.close();
  const r = await build.buildAndSwapIndex({ paths: [], copyExisting: true, progress: {} });
  const db2 = dbmod.openDb(RAG);
  const after = { chunks: db2.prepare("SELECT COUNT(*) c FROM chunks").get().c, vec: db2.prepare("SELECT COUNT(*) c FROM chunks_vec").get().c };
  // FTS still functional
  const fts = db2.prepare("SELECT COUNT(*) c FROM chunks_fts WHERE chunks_fts MATCH 'quantum'").get().c;
  // vectors still queryable (KNN)
  const { embed } = await jiti.import("C:/Users/connessn/.pi/agent/extensions/pi-local-rag/embed.ts", { default: false, try: false });
  const qv = await embed("quantum entanglement particles");
  const buf = Buffer.from(new Float32Array(qv).buffer);
  const knn = db2.prepare("SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? LIMIT 3").bind(buf).all();
  db2.close();
  ok("T2 no-op build keeps data", r.indexed === 0 && r.copied === 0 && r.pruned === 0 && after.chunks === before.chunks && after.vec === before.vec,
    `indexed=${r.indexed} pruned=${r.pruned} chunks ${before.chunks}->${after.chunks} vec ${before.vec}->${after.vec}`);
  ok("T2 FTS functional", fts > 0, `fts 'quantum' rows=${fts}`);
  ok("T2 vector KNN functional", knn.length === Math.min(3, before.vec), `knn rows=${knn.length} (vectors=${before.vec}) nearest dist=${knn[0]?.distance?.toFixed(4)}`);
  ok("T2 no leftovers", countSecondary(RAG) === 0, `secondary=${countSecondary(RAG)}`);
}

// ── T3: incremental + prune (add C, skip unchanged A, prune B) ──
{
  const db = dbmod.openDb(RAG);
  const bChunks = db.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(B).c;
  db.close();
  const r = await build.buildAndSwapIndex({ paths: [A, C], copyExisting: true, deletePaths: [B], progress: {} });
  const db2 = dbmod.openDb(RAG);
  const files = db2.prepare("SELECT path FROM files ORDER BY path").all().map(f => f.path);
  const bLeft = db2.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(B).c;
  const cCount = db2.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(C).c;
  db2.close();
  ok("T3 incremental + prune", r.indexed === 1 && r.pruned === bChunks && files.length === 2 && !files.includes(B) && files.includes(C) && bLeft === 0 && cCount > 0,
    `indexed=${r.indexed} pruned=${r.pruned} files=${files.map(f => f.split(/[\\/]/).pop()).join(",")} bLeft=${bLeft}`);
  ok("T3 no leftovers", countSecondary(RAG) === 0, `secondary=${countSecondary(RAG)}`);
}

// ── T3b: index one more file so T4's force-prune rule has a stale row to drop ──
{
  const r = await build.buildAndSwapIndex({ paths: [A, C, D], copyExisting: true, progress: {} });
  const db = dbmod.openDb(RAG);
  const dChunks = db.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(D).c;
  db.close();
  ok("T3b delta file indexed", r.indexed === 1 && r.pruned === 0 && dChunks > 0,
    `indexed=${r.indexed} pruned=${r.pruned} dChunks=${dChunks}`);
}

// ── T4: force build ends with EXACTLY the passed files (force-prune rule) ──
{
  // Capture D's rows BEFORE the force build: the rule prunes every indexed
  // file that is not in the passed path list, so D must disappear with them.
  const dbPre = dbmod.openDb(RAG);
  const dChunks = dbPre.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(D).c;
  dbPre.close();
  const r = await build.buildAndSwapIndex({ paths: [A, C], force: true, copyExisting: false, progress: {} });
  const db = dbmod.openDb(RAG);
  const files = db.prepare("SELECT COUNT(*) c FROM files").get().c;
  const fileRows = db.prepare("SELECT path FROM files ORDER BY path").all().map(f => f.path);
  const chunks = db.prepare("SELECT COUNT(*) c FROM chunks").get().c;
  const vec = db.prepare("SELECT COUNT(*) c FROM chunks_vec").get().c;
  const dLeft = db.prepare("SELECT COUNT(*) c FROM files WHERE path = ?").get(D).c;
  const dChunksLeft = db.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(D).c;
  db.close();
  ok("T4 force ends with exactly the passed files",
    r.copied === 0 && r.indexed === 2 && r.pruned === dChunks && files === 2 && fileRows.length === 2 &&
    !fileRows.includes(D) && dLeft === 0 && dChunksLeft === 0 && chunks > 0 && vec === chunks,
    `indexed=${r.indexed} pruned=${r.pruned}/${dChunks} files=${files} dLeft=${dLeft} dChunksLeft=${dChunksLeft} chunks=${chunks} vec=${vec}`);
  ok("T4 no leftovers", countSecondary(RAG) === 0, `secondary=${countSecondary(RAG)}`);
}

// ── T5: (removed — Windows does not enforce dir read-only via chmod on this
// machine, so EPERM cannot be induced that way. Crash behavior is covered by
// interrupt-test.mjs: a build killed mid-flight leaves the LIVE index
// byte-for-byte unchanged — its single write transaction never commits —
// and in-place builds create no secondary files at all.)

// ── T4b: prune-only build (paths: []) — the single transaction must still run ──
{
  const dbPre = dbmod.openDb(RAG);
  const cChunks = dbPre.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(C).c;
  dbPre.close();
  const r = await build.buildAndSwapIndex({ paths: [], deletePaths: [C], progress: {} });
  const db = dbmod.openDb(RAG);
  const files = db.prepare("SELECT path FROM files").all().map(f => f.path);
  const cLeft = db.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = ?").get(C).c;
  const cFileLeft = db.prepare("SELECT COUNT(*) c FROM files WHERE path = ?").get(C).c;
  db.close();
  ok("T4b prune-only build runs the tx", r.indexed === 0 && r.pruned === cChunks && files.length === 1 && !files.includes(C) && cLeft === 0 && cFileLeft === 0,
    `pruned=${r.pruned}/${cChunks} files=${files.length} cLeft=${cLeft}`);
}

// ── T6: build lock serializes builds ──
{
  const order = [];
  const p1 = build.withBuildLock("one", async () => {
    order.push("one-start");
    await new Promise(r => setTimeout(r, 200));
    order.push("one-end");
  });
  const p2 = build.withBuildLock("two", async () => {
    order.push("two-start");
    order.push("two-end");
  });
  await Promise.all([p1, p2]);
  ok("T6 lock serializes", order.join(",") === "one-start,one-end,two-start,two-end", order.join(","));
}

// ── T7: orphan cleanup ──
{
  fs.writeFileSync(path.join(RAG, "rag.db.build-12345-abcd"), "orphan");
  fs.writeFileSync(path.join(RAG, "rag.db.build-12345-abcd-wal"), "orphan wal");
  fs.writeFileSync(path.join(RAG, "rag.db.old-999"), "orphan aside");
  const removed = build.cleanupOrphanedSecondaries(RAG);
  ok("T7 orphan cleanup", removed === 3 && countSecondary(RAG) === 0, `removed=${removed}`);
}

// ── T8: Phase A binary-file guard — chunking.acceptable() ──
// Isolated: only calls the pure predicate against fixtures in an OS temp dir
// (PI_RAG_DIR above already points at rag_bg_test, never the live store).
{
  const chunking = await jiti.import("C:/Users/connessn/.pi/agent/extensions/pi-local-rag/chunking.ts", { default: false, try: false });
  const kmod = await jiti.import("C:/Users/connessn/.pi/agent/extensions/pi-local-rag/constants.ts", { default: false, try: false });
  const allowed = new Set([".txt", ".rst", ".dat", ".html"]); // allowed-TEXT-ext branch under test
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rag-bin-guard-"));
  const p = (n) => path.join(dir, n).replace(/\\/g, "/");
  const nulTxt = p("nul.txt");
  fs.writeFileSync(nulTxt, Buffer.concat([Buffer.from("binary-looking "), Buffer.from([0]), Buffer.from(" tail")]));
  const okTxt = p("ok.txt");
  fs.writeFileSync(okTxt, "# fine\ntext with no nul bytes at all\n".repeat(10));
  const bigTxt = p("big.txt"); // tiny on disk: the size cap rides the ARGUMENT (no 50 MB fixture)
  fs.writeFileSync(bigTxt, "the size argument does the rejecting, not the byte count\n");
  const nulDocx = p("nul.docx"); // BINARY_DOC_EXTS member — legitimately binary, never sniffed
  fs.writeFileSync(nulDocx, Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 1, 2, 0]));
  const nulPdf = p("nul.pdf"); // .pdf is in NEITHER set (sidecar-conversion design) → extension filter only
  fs.writeFileSync(nulPdf, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0, 1, 2]));

  // Capture the guard's one-shot warning lines (format is part of the contract).
  const origWrite = process.stderr.write;
  let captured = "";
  process.stderr.write = function (c) { captured += String(c); return true; };
  let nulRejected, bigRejected, okPassed, docxPassed, pdfFiltered, pdfSilent;
  try {
    const nulSize = fs.statSync(nulTxt).size;
    nulRejected = chunking.acceptable(nulTxt, nulSize, allowed) === false;
    chunking.acceptable(nulTxt, nulSize, allowed); // 2nd call: verdict stable, warning must NOT repeat
    bigRejected = chunking.acceptable(bigTxt, kmod.TEXT_MAX_BYTES + 1, allowed) === false;
    okPassed = chunking.acceptable(okTxt, fs.statSync(okTxt).size, allowed) === true;
    docxPassed = chunking.acceptable(nulDocx, fs.statSync(nulDocx).size, allowed) === true;
    pdfFiltered = chunking.acceptable(nulPdf, fs.statSync(nulPdf).size, allowed) === false;
    pdfSilent = !captured.includes("nul.pdf"); // rejected purely by the extension filter — the guard never engaged
  } finally {
    process.stderr.write = origWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const warnNul = /RAG skipped binary-looking file [^\n]*nul\.txt \(NUL byte in first 8 KB\)/.test(captured);
  const warnBig = /RAG skipped binary-looking file [^\n]*big\.txt \(size 50000001 > limit 50000000\)/.test(captured);
  const warnOnce = captured.split("RAG skipped binary-looking file ").length - 1 === 2; // 2 distinct paths → exactly 2 lines

  ok("T8 NUL .txt rejected", nulRejected, "acceptable(nul.txt) === false");
  ok("T8 oversized .txt rejected", bigRejected, `size ${kmod.TEXT_MAX_BYTES + 1} > limit ${kmod.TEXT_MAX_BYTES}`);
  ok("T8 normal .txt passes", okPassed, "acceptable(ok.txt) === true");
  ok("T8 BINARY_DOC .docx with NUL still passes", docxPassed, "binary-doc branch never NUL-sniffed");
  ok("T8 .pdf with NUL: extension filter only, guard silent", pdfFiltered && pdfSilent, "acceptable(nul.pdf) === false with no guard warning");
  ok("T8 warning format + one line per distinct path", warnNul && warnBig && warnOnce,
    JSON.stringify(captured.replace(/\r\x1b\[2K/g, "").trim()));
}

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
