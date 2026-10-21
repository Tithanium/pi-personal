// run-mirror.mjs — hermetic smoke for mirror.ts (v3 = VALIDATOR/DATE criterion, zero content digest).
//
// hermetic checks (all throw-first style, every failure listed):
//   1. v2 schema: defaultConfig has NO mirrorEveryMs, HAS mirrorRevalidatePerRun, 21 keys
//   2. stored junk mirrorEveryMs is dropped by the stale-key whitelist
//   3. OFF (no sources/dump) → "" silently, zero notes
//   4. initial crawl: same-host boundary, non-html + fragment filters, depth cap,
//      12 pages, .mirror-manifest never collectible, auto-track exactly once
//   5. revalidation = CONDITIONAL ONLY (If-None-Match on every validator page,
//      plain GET only for the validator-less page) — never a blind refetch
//   6. all-unchanged pass → SILENT (zero notes) and ZERO writes (mtimes frozen)
//   7. mirrorRevalidatePerRun = round-robin cap (next = least recently validated)
//   8. remote change (validators changed) → ONLY that file rewritten
//   9. validator-less page → re-GET, byte-COUNT equal → no write (size
//      fallback, no digest)
//  10. local manual edit survives a 304 (server unchanged) — never stomped
//  11. ancient validatedAt still yields conditional checks only — oldness never
//      provokes an age-based refetch (the removed mirrorEveryMs criterion)
//  12. depth 0 = seed only + invalid source reported
//  13. offline (server closed): never throws, circuit-breaker abort line after
//      8 consecutive network failures, dump intact
//  14. v3 criterion: validator-less same-byte-count change is invisible
//      (documented, no digest) / different byte count → written + reported
//  14b. NETWORK GATE (no automatic refetch — ASK FIRST): bootstrap (0 known
//      pages) never calls the confirmation and fetches the seed unasked;
//      an answered Yes receives the REAL count and keeps the conditional
//      behavior; an answered No OR NO options object at all (the
//      rag_index-tool-style non-interactive caller) = ZERO fetches, ZERO
//      writes, silent, never throws
//  15. revalidationPrompt(): 0/1/N wording — count always present
//      (thousands-grouped), singular for 1, and NEVER any
//      duration/estimate text
//  16. pageFile(): readable `<host>__<path~….html>` names — spec example,
//      trailing slash, query/fragment strip, forbidden-char/port → ~,
//      180-char cap (host kept), collision → -<8 hex sha256> before .html
//      including the case-insensitive (Windows) form
//  17. ONE-SHOT legacy dump migration: 64-hex files + manifest → readable
//      names, TEMP-store rows (files/chunks/chunks_fts) moved in ONE
//      transaction, chunks.id left on the OLD-path digest (no re-embed),
//      dump stays auto-tracked; db-helper PK conflict → whole batch rolled
//      back, the same pair alone applies to all three tables
//  18. CRASH-WINDOW convergence (the DATABASE phase alone, no Phase D work):
//      manifest + dump files ALREADY readable while the TEMP-store rows still
//      key the sha256-hex paths (process killed between saveManifest() and the
//      row transaction) → the database-driven phase converges
//      files/chunks/chunks_fts with ZERO file renames and a frozen manifest
//      (the old manifest-driven early return made those rows unreachable),
//      and a second call is a complete no-op
//
// Windows note: NO process.exit() and NO closeAllConnections() — a kept-alive
// socket racing the teardown trips the libuv UV_HANDLE_CLOSING assert
// (0xC0000409). Fixture responses carry `connection: close` and teardown is a
// plain server.close(); the exit code is set via process.exitCode.
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync, appendFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ─── pin the store BEFORE any config import (hermetic) ───────────────────────
process.env.PI_RAG_DIR = mkdtempSync(join(tmpdir(), "pi-mirror2-"));
const { defaultConfig, loadConfig } = await import(new URL("../../config.ts", import.meta.url).href);
const { mirrorPrepStep, pageFile, revalidationPrompt } = await import(new URL("../../mirror.ts", import.meta.url).href);
const { collectFiles } = await import(new URL("../../chunking.ts", import.meta.url).href);

let total = 0, failed = 0;
const check = (name, cond, detail) => {
  total++;
  if (cond) console.log(`ok ${total}  ${name}`);
  else { failed++; console.log(`FAIL ${total}  ${name}${detail ? ` — ${detail}` : ""}`); }
};

// ─── local fixture: 11 indexable pages + 1 validator-less + 1 offdepth ───────
const state = {
  aBody: `<html><body><h1>A1</h1><a href="/deep.html">deep</a></body></html>`,
  aETag: `W/"a-v1"`,
};
const DEEP = `<html><body><h1>DEEP</h1></body></html>`;
const page = (n) => `<html><body><h1>${n}</h1></body></html>`;
let novalBody = page("noval");
let log = []; // { path, cond }
let srv = null;
let BASE = "";

const ROUTES = {
  "/": {
    etag: 'W/"root-1"',
    body: `<html><body><nav>` +
      `<a href="/a.html">a</a><a href="/b.html">b</a><a href="/noval.html">n</a>` +
      [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `<a href="/p${i}.html">p${i}</a>`).join("") +
      `</nav><a href="style.css">css</a><a href="http://127.0.0.1:9/offsite.html">out</a><a href="#top">top</a></body></html>`,
  },
  "/a.html": { etag: () => state.aETag, body: () => state.aBody },
  "/b.html": { etag: 'W/"b-1"', body: page("b") },
  "/noval.html": { etag: undefined, body: () => novalBody }, // server never sends a validator
  "/deep.html": { etag: 'W/"deep-1"', body: DEEP },   // depth-2 → never reached at depth 1
};
for (let i = 1; i <= 8; i++) ROUTES[`/p${i}.html`] = { etag: `W/"p${i}-1"`, body: page(`p${i}`) };

function startServer() {
  return new Promise((res) => {
    srv = createServer((req, r) => {
      const u = new URL(req.url, BASE || "http://127.0.0.1");
      const route = ROUTES[u.pathname];
      const inm = req.headers["if-none-match"];
      log.push({ path: u.pathname, cond: !!inm });
      if (!route) {
        r.writeHead(404, { "connection": "close", "content-type": "text/plain" });
        r.end("not found");
        return;
      }
      const etag = typeof route.etag === "function" ? route.etag() : route.etag;
      if (etag && inm === etag) { // validator match → conditional confirmation
        r.writeHead(304, { "connection": "close", etag });
        r.end();
        return;
      }
      const body = typeof route.body === "function" ? route.body() : route.body;
      const headers = { "connection": "close", "content-type": "text/html; charset=utf-8" };
      if (etag) headers.etag = etag;
      r.writeHead(200, headers);
      r.end(body);
    });
    srv.listen(0, "127.0.0.1", () => { BASE = `http://127.0.0.1:${srv.address().port}`; res(); });
  });
}

const notes = [];
const N = (msg, level) => notes.push({ level: level || "info", msg });
// Default opts for every network-bearing check: an answered "Yes" (the
// NETWORK GATE only asks when known pages exist). NO_UI = caller without any
// options object — the non-interactive path (rag_index tool / tests / print).
const YES = { confirmRevalidate: async () => true };
const NO_UI = null;
async function run(cfg, opts = YES) {
  notes.length = 0; log.length = 0;
  const out = await mirrorPrepStep(cfg, N, opts ?? undefined);
  return { out, notes: [...notes], log: [...log] };
}
const mkCfg = (over) => ({ ...defaultConfig(), mirrorDelayMs: 0, mirrorMaxPages: 50, ...over });
const htmlCount = (dir) => readdirSync(dir).filter((f) => f.endsWith(".html")).length;
const snap = (dir) => Object.fromEntries(
  readdirSync(dir).filter((f) => f.endsWith(".html")).map((f) => [f, statSync(join(dir, f)).mtimeMs]));
const changedFiles = (dir, before) => Object.keys(before).filter(
  (f) => existsSync(join(dir, f)) && statSync(join(dir, f)).mtimeMs !== before[f]);

// ═══ 1–2. v2 schema + stale-key whitelist ═══════════════════════════════════
const d = defaultConfig();
check("schema: NO mirrorEveryMs anywhere in defaultConfig", !("mirrorEveryMs" in d));
check("schema: mirrorRevalidatePerRun present and defaults to 0 (all)", d.mirrorRevalidatePerRun === 0);
check("schema: key count is still the conscious pin 21", Object.keys(d).length === 21, String(Object.keys(d).length));
{
  const cfgPath = join(process.env.PI_RAG_DIR, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ mirrorEveryMs: 999, mirrorRevalidatePerRun: 5, ragTopK: 5 }, null, 2));
  const lc = loadConfig();
  check("stored junk: mirrorEveryMs dropped by whitelist, mirrorRevalidatePerRun honoured",
    !("mirrorEveryMs" in lc) && lc.mirrorRevalidatePerRun === 5,
    JSON.stringify({ every: lc.mirrorEveryMs, rv: lc.mirrorRevalidatePerRun }));
  rmSync(cfgPath, { force: true });
}

// ═══ 3. OFF ═════════════════════════════════════════════════════════════════
{
  const r = await run(mkCfg({ mirrorSources: [], mirrorDumpFolder: "" }));
  check("OFF: returns '' with zero notifications", r.out === "" && r.notes.length === 0,
    JSON.stringify(r.notes));
}

// ═══ 4. initial crawl ═══════════════════════════════════════════════════════
await startServer();
const dump1 = join(process.env.PI_RAG_DIR, "dump1");
const cfg1 = mkCfg({ mirrorSources: [BASE], mirrorDumpFolder: dump1, mirrorDepth: 1 });
{
  const r = await run(cfg1);
  const paths = r.log.map((l) => l.path).sort();
  const expect = ["/", "/a.html", "/b.html", "/noval.html"]
    .concat([1, 2, 3, 4, 5, 6, 7, 8].map((i) => `/p${i}.html`)).sort();
  check("crawl: 12 pages requested, exact same-host set (css/offsite/fragment filtered)",
    JSON.stringify(paths) === JSON.stringify(expect), JSON.stringify(paths));
  check("crawl: /deep.html (depth 2) and style.css/offsite never requested", !r.log.some((l) => l.path === "/deep.html"));
  check("crawl: summary reports '12 new'", r.notes.length === 1 && r.notes[0].msg.includes("12 new"),
    JSON.stringify(r.notes.map((n) => n.msg)));
  check("crawl: 12 html files on dump", htmlCount(dump1) === 12, String(htmlCount(dump1)));
  const files = collectFiles(dump1, undefined, []);
  check("manifest (.mirror-manifest) is never collectible", !files.some((f) => f.includes(".mirror-manifest")),
    JSON.stringify(files.filter((f) => f.includes("manifest"))));
  check("auto-track: dump appended to trackedPaths exactly once",
    cfg1.trackedPaths.filter((p) => p === dump1).length === 1);
}
const snap1 = snap(dump1);

// ═══ 5–6. full revalidation: conditional only, silent, zero writes ══════════
{
  const r = await run(cfg1);
  const conds = r.log.filter((l) => l.cond).length;
  const plains = r.log.filter((l) => !l.cond).length;
  check("revalidate: all 12 known pages requested", r.log.length === 12, String(r.log.length));
  check("revalidate: 11 conditional (If-None-Match), only the validator-less page is a plain GET",
    conds === 11 && plains === 1 && r.log.find((l) => !l.cond)?.path === "/noval.html",
    JSON.stringify({ conds, plains, plain: r.log.find((l) => !l.cond)?.path }));
  check("revalidate: all-unchanged pass is SILENT (pdf2text noise rule)", r.notes.length === 0,
    JSON.stringify(r.notes.map((n) => n.msg)));
  check("revalidate: ZERO writes — every mtime frozen", changedFiles(dump1, snap1).length === 0,
    JSON.stringify(changedFiles(dump1, snap1)));
  const man = JSON.parse(readFileSync(join(dump1, ".mirror-manifest"), "utf-8"));
  check("revalidate: validatedAt stamped on all 12 manifest entries",
    Object.values(man.pages).filter((e) => e.validatedAt).length === 12, String(Object.values(man.pages).length));
}

// ═══ 7. round-robin cap ═════════════════════════════════════════════════════
{
  cfg1.mirrorRevalidatePerRun = 1;
  const r1 = await run(cfg1);
  check("cap=1: exactly 1 conditional request, on the least recently validated page '/'",
    r1.log.length === 1 && r1.log[0].cond && r1.log[0].path === "/", JSON.stringify(r1.log));
  const r2 = await run(cfg1);
  check("cap=1: next run moves on to the next page ('/a.html')", r2.log.length === 1 && r2.log[0].path === "/a.html",
    JSON.stringify(r2.log));
  cfg1.mirrorRevalidatePerRun = 0; // back to: all known pages
}

// ═══ 8. remote modification → only that file rewritten ══════════════════════
{
  state.aBody = `<html><body><h1>A2-MODIFIED</h1><a href="/deep.html">deep</a></body></html>`;
  state.aETag = `W/"a-v2"`;
  const r = await run(cfg1);
  check("update: conditional pass over all 12", r.log.length === 12 && r.log.filter((l) => l.cond).length === 11,
    JSON.stringify({ n: r.log.length, c: r.log.filter((l) => l.cond).length }));
  check("update: ONE summary line '1 updated, 0 new, 11 unchanged … 12/12'",
    r.notes.length === 1 &&
    r.notes[0].msg.includes("1 updated, 0 new, 11 unchanged") &&
    r.notes[0].msg.includes("revalidated 12/12"),
    JSON.stringify(r.notes.map((n) => n.msg)));
  const changed = changedFiles(dump1, snap1);
  check("update: ONLY one dump file was rewritten, and it carries the new server content",
    changed.length === 1 && readFileSync(join(dump1, changed[0]), "utf-8").includes("A2-MODIFIED"),
    JSON.stringify(changed));
}

// ═══ 9–10. validator-less page + local edit preservation ════════════════════
{
  const before = snap(dump1);
  const bFile = readdirSync(dump1).find((f) => f.endsWith(".html") &&
    readFileSync(join(dump1, f), "utf-8").includes("<h1>b</h1>"));
  check("local-edit: fixture found the /b.html dump file", !!bFile, bFile);
  appendFileSync(join(dump1, bFile), "<!-- LOCAL-EDIT-MARKER -->");
  const beforeLocal = snap(dump1);

  const r = await run(cfg1); // server content unchanged everywhere → 304s
  check("local-edit + validator-less: pass SILENT", r.notes.length === 0, JSON.stringify(r.notes.map((n) => n.msg)));
  check("local-edit: the manually edited file was NOT stomped",
    readFileSync(join(dump1, bFile), "utf-8").includes("LOCAL-EDIT-MARKER"));
  const novalFile = (() => {
    const man = JSON.parse(readFileSync(join(dump1, ".mirror-manifest"), "utf-8"));
    return man.pages[`${BASE}/noval.html`].file;
  })();
  check("validator-less page: size-equal from a plain GET → still NO write (byte-count, no digest)",
    statSync(join(dump1, novalFile)).mtimeMs === beforeLocal[novalFile],
    String(statSync(join(dump1, novalFile)).mtimeMs - beforeLocal[novalFile]));
  check("304-pass writes nothing at all (mtimes all frozen after the local edit)",
    changedFiles(dump1, beforeLocal).length === 0,
    JSON.stringify(changedFiles(dump1, beforeLocal)));
}

// ═══ 11. ancient validatedAt never causes an age-based refetch ══════════════
{
  const manPath = join(dump1, ".mirror-manifest");
  const man = JSON.parse(readFileSync(manPath, "utf-8"));
  for (const e of Object.values(man.pages)) e.validatedAt = "1970-01-01T00:00:00.000Z";
  writeFileSync(manPath, JSON.stringify(man, null, 2));
  const before = snap(dump1);
  const r = await run(cfg1);
  check("oldness: even 1970 validatedAt provokes CONDITIONAL checks only (11 cond + 1 plain)",
    r.log.length === 12 && r.log.filter((l) => l.cond).length === 11, JSON.stringify(r.log.filter((l) => !l.cond)));
  check("oldness: zero writes (no refetch-and-rewrite), pass silent",
    changedFiles(dump1, before).length === 0 && r.notes.length === 0,
    JSON.stringify({ chg: changedFiles(dump1, before), notes: r.notes.map((n) => n.msg) }));
}

// ═══ 12. v3 criterion: validators/byte-count ONLY — no digest ═══════════════
{
  const manPath = join(dump1, ".mirror-manifest");
  const man = JSON.parse(readFileSync(manPath, "utf-8"));
  const novalFile = man.pages[`${BASE}/noval.html`].file;

  // (a) validator-less remote change with the SAME byte count → undetectable
  //     without a digest → deliberately NOT written (documented v3 limitation)
  let before = snap(dump1);
  novalBody = page("NOVAX");                        // same length as "noval"
  let r = await run(cfg1);
  check("v3: same-byte-count validator-less change → NO write (size fallback, no digest)",
    changedFiles(dump1, before).length === 0 && r.notes.length === 0,
    JSON.stringify({ chg: changedFiles(dump1, before), notes: r.notes.map((n) => n.msg) }));

  // (b) validator-less change with a DIFFERENT byte count → written + reported
  before = snap(dump1);
  novalBody = page("noval-grown-longer");
  r = await run(cfg1);
  check("v3: different-byte-count validator-less change → written + '1 updated' reported",
    changedFiles(dump1, before).length === 1 &&
    readFileSync(join(dump1, novalFile), "utf-8").includes("noval-grown-longer") &&
    r.notes.length === 1 && r.notes[0].msg.includes("1 updated"),
    JSON.stringify({ chg: changedFiles(dump1, before), notes: r.notes.map((n) => n.msg) }));

  novalBody = page("noval");                        // restore fixture baseline
}

// ═══ 13. depth 0 (? seed only) + invalid source report ══════════════════════
{
  const dump3 = join(process.env.PI_RAG_DIR, "dump3");
  const cfg3 = mkCfg({ mirrorSources: ["not-a-url", BASE], mirrorDumpFolder: dump3, mirrorDepth: 0 });
  const r = await run(cfg3);
  check("depth 0: seed fetched only (1 request, no link hop)", r.log.length === 1 && r.log[0].path === "/",
    JSON.stringify(r.log));
  check("invalid source reported once as a warning",
    r.notes.some((n) => n.level === "warning" && n.msg.includes("not a valid http(s) URL")),
    JSON.stringify(r.notes.map((n) => n.msg)));
}

// ═══ 14b. NETWORK GATE: never refetch implicitly — ask first ═══════════════
{
  // (a) 0 known pages = first bootstrap → the confirmation is NEVER demanded
  //     and the seed fetch runs unasked (returns false when called — it must
  //     not be called at all).
  let asked = "not-called";
  const dumpBoot = join(process.env.PI_RAG_DIR, "dump-boot");
  const cfgBoot = mkCfg({ mirrorSources: [BASE], mirrorDumpFolder: dumpBoot, mirrorDepth: 0 });
  const rBoot = await run(cfgBoot, { confirmRevalidate: async (n) => { asked = n; return false; } });
  check("gate bootstrap: 0 known pages → confirmation NEVER demanded, seed fetched unasked",
    asked === "not-called" && rBoot.log.length === 1 && rBoot.log[0].path === "/" &&
    readdirSync(dumpBoot).some((f) => f.endsWith(".html")),
    JSON.stringify({ asked, log: rBoot.log }));

  // (b) 12 known pages → the confirmation receives the REAL count; Yes keeps
  //     today's behavior (conditional requests, 11×304 + 1 validator-less GET).
  let count = -1;
  const rYes = await run(cfg1, { confirmRevalidate: async (n) => { count = n; return true; } });
  check("gate Yes: confirm gets the real count (12) → full conditional pass, behavior unchanged",
    count === 12 && rYes.log.length === 12 && rYes.log.filter((l) => l.cond).length === 11,
    JSON.stringify({ count, n: rYes.log.length, plains: rYes.log.filter((l) => !l.cond).length }));

  // (c) answered No → ZERO network requests, ZERO writes, silent pass while
  //     the build would proceed from the dump already on disk.
  const snapGate = snap(dump1);
  const rNo = await run(cfg1, { confirmRevalidate: async () => false });
  check("gate No: ZERO fetches, ZERO writes, silent — build proceeds from the dump on disk",
    rNo.log.length === 0 && rNo.notes.length === 0 && changedFiles(dump1, snapGate).length === 0,
    JSON.stringify({ log: rNo.log, notes: rNo.notes.map((n) => n.msg), changed: changedFiles(dump1, snapGate) }));

  // (d) non-interactive caller: NO options object at all (the rag_index-tool
  //     shape) → no popup possible, no confirm, still ZERO network.
  const rTool = await run(cfg1, NO_UI);
  check("gate non-interactive (no options object): ZERO fetches, silent, never throws",
    rTool.log.length === 0 && rTool.notes.length === 0 && rTool.out === dump1,
    JSON.stringify({ log: rTool.log, notes: rTool.notes.map((n) => n.msg), out: rTool.out }));
}

// ═══ 14. offline: circuit breaker, no throw, dump intact ════════════════════
{
  await new Promise((res) => srv.close(res));
  const before = snap(dump1);
  const bFile = readdirSync(dump1).find((f) => f.endsWith(".html") &&
    readFileSync(join(dump1, f), "utf-8").includes("LOCAL-EDIT-MARKER"));
  const r = await run(cfg1);
  check("offline: never throws, dump file count intact", htmlCount(dump1) === 12, String(htmlCount(dump1)));
  check("offline: ONE report line, warning, with URL + ECONNREFUSED cause",
    r.notes.length === 1 && r.notes[0].level === "warning" &&
    r.notes[0].msg.includes("ECONNREFUSED"), JSON.stringify(r.notes.map((n) => n.msg)));
  check("offline: circuit breaker aborted after 8 consecutive NETWORK failures",
    r.notes[0].msg.includes("aborted after 8 consecutive network failures"),
    r.notes[0].msg.slice(0, 300));
  check("offline: zero local writes", changedFiles(dump1, before).length === 0,
    JSON.stringify(changedFiles(dump1, before)));
  check("offline: local edit still present", readFileSync(join(dump1, bFile), "utf-8").includes("LOCAL-EDIT-MARKER"));
}

// ─── 15. revalidationPrompt wording — count only, 0/1/N, NEVER a duration ───
{
  check("prompt 1 = SINGULAR verbatim",
    revalidationPrompt(1) === "Revalidate 1 mirrored page from the network?", revalidationPrompt(1));
  check("prompt N = PLURAL with thousands grouping (2,197)",
    revalidationPrompt(2197) === "Revalidate 2,197 mirrored pages from the network?", revalidationPrompt(2197));
  check("prompt never leaks any duration/estimate text (0/1/12/2197)",
    [0, 1, 12, 2197].map(revalidationPrompt)
      .every((s) => !/\b(min|mins|minute|minutes|sec|secs|second|seconds|hour|hours|estimat\w*|duration|eta)\b/i.test(s)),
    JSON.stringify([0, 1, 12, 2197].map(revalidationPrompt)));
}

// ─── 16. pageFile: readable <host>__<path~…>.html filenames ─────────────────
{
  check("pageFile: spec example (path's .html kept, single extension)",
    pageFile("https://3mah.github.io/fedoo-docs/stable/contact.html") ===
      "3mah.github.io__fedoo-docs~stable~contact.html",
    pageFile("https://3mah.github.io/fedoo-docs/stable/contact.html"));
  check("pageFile: trailing slash drops the empty trailing segment",
    pageFile("https://3mah.github.io/fedoo-docs/stable/") === "3mah.github.io__fedoo-docs~stable.html",
    pageFile("https://3mah.github.io/fedoo-docs/stable/"));
  check("pageFile: query + fragment stripped first",
    pageFile("https://3mah.github.io/fedoo-docs/stable/contact.html?v=2#top") ===
      "3mah.github.io__fedoo-docs~stable~contact.html",
    pageFile("https://3mah.github.io/fedoo-docs/stable/contact.html?v=2#top"));
  check("pageFile: forbidden Windows chars + port colon → ~",
    pageFile("https://host.test/a:b|c.html") === "host.test__a~b~c.html" &&
    pageFile("http://127.0.0.1:8080/x.html") === "127.0.0.1~8080__x.html",
    `${pageFile("https://host.test/a:b|c.html")} | ${pageFile("http://127.0.0.1:8080/x.html")}`);
  check("pageFile: root path → bare host + .html",
    pageFile("https://3mah.github.io/") === "3mah.github.io.html", pageFile("https://3mah.github.io/"));
  check("pageFile: 180-char cap — host kept, path truncated, still .html",
    (() => {
      const n = pageFile("https://cap.test/" + "seg/".repeat(60) + "page.html");
      return n.length <= 180 && n.startsWith("cap.test__") && n.endsWith(".html");
    })(),
    `len=${pageFile("https://cap.test/" + "seg/".repeat(60) + "page.html").length}`);
  check("pageFile: collision (same sanitized name) → -<8 hex> before .html, ≤180",
    (() => {
      const t = new Map();
      const u1 = "https://col.test/x.html?one";
      const u2 = "https://col.test/x.html?two"; // query stripped → SAME base name
      const a = pageFile(u1, t); t.set(a.toLowerCase(), u1);
      const b = pageFile(u2, t);
      return a === "col.test__x.html" && /^col\.test__x-[0-9a-f]{8}\.html$/.test(b) && b.length <= 180;
    })(), pageFile("https://col.test/x.html?two"));
  check("pageFile: case-insensitive collision (Windows) → suffix too",
    (() => {
      const t = new Map();
      const u1 = "https://col.test/x.html";
      const u3 = "https://col.test/X.html"; // differs ONLY by case
      const a = pageFile(u1, t); t.set(a.toLowerCase(), u1);
      const c = pageFile(u3, t);
      return /^col\.test__X-[0-9a-f]{8}\.html$/.test(c);
    })(), pageFile("https://col.test/X.html"));
}

// ─── 17. ONE-SHOT legacy dump migration (files + manifest + index rows) ─────
{
  const dumpL = join(process.env.PI_RAG_DIR, "dump-legacy");
  mkdirSync(dumpL, { recursive: true });
  const urls = [`${BASE}/a.html`, `${BASE}/b.html`, `${BASE}/noval.html`];
  const hex64 = (u) => `${createHash("sha256").update(u).digest("hex")}.html`;
  const pages = {};
  for (const u of urls) {
    writeFileSync(join(dumpL, hex64(u)), `<html><body><h1>legacy ${u}</h1></body></html>`);
    pages[u] = { file: hex64(u), url: u, finalUrl: u, fetchedAt: "2026-01-01T00:00:00.000Z", size: 64, depth: 1 };
  }
  writeFileSync(join(dumpL, ".mirror-manifest"),
    JSON.stringify({ updatedAt: "2026-01-01T00:00:00.000Z", pages }, null, 2));

  // Pre-seed the TEMP store (PI_RAG_DIR pinned to a fresh mkdtemp at module
  // top — the LIVE rag.db is never opened here) with rows for the OLD paths,
  // in the production id shape `sha256(path)-lineStart`.
  const dbmod = await import(new URL("../../db.ts", import.meta.url).href);
  const oldPath = (u) => join(dumpL, hex64(u)).replace(/\\/g, "/");
  const insFile = (p) => db.prepare(
    "INSERT OR REPLACE INTO files(path,hash,chunks,indexed,size,embedded) VALUES (?,?,?,?,?,?)",
  ).run(p, "h", 1, "2026-01-01T00:00:00.000Z", 64, 1);
  const insChunk = (id, p) => db.prepare(
    "INSERT OR REPLACE INTO chunks(id,file_path,chunk_content,line_start,line_end,chunk_hash,indexed_at,tokens) VALUES (?,?,?,?,?,?,?,?)",
  ).run(id, p, "legacy chunk body", 1, 2, "ch", "2026-01-01T00:00:00.000Z", 4);
  let db = dbmod.openDb();
  for (const u of urls) {
    insChunk(`${createHash("sha256").update(oldPath(u)).digest("hex")}-1`, oldPath(u));
    insFile(oldPath(u));
  }
  db.close();

  const cfgL = mkCfg({ mirrorSources: [BASE], mirrorDumpFolder: dumpL, mirrorDepth: 1 });
  const r = await run(cfgL, NO_UI); // local-only migration; non-interactive → ZERO network
  const man = JSON.parse(readFileSync(join(dumpL, ".mirror-manifest"), "utf-8"));
  const HEX = /^[0-9a-f]{64}\.html$/;
  const names = readdirSync(dumpL).filter((f) => f.endsWith(".html"));
  check("migration: all 64-hex files renamed to their readable pageFile names",
    names.length === 3 && names.every((f) => !HEX.test(f)) &&
    urls.every((u) => existsSync(join(dumpL, pageFile(u)))),
    JSON.stringify(names));
  check("migration: manifest entries follow the rename (one atomic write)",
    urls.every((u) => man.pages[u] && man.pages[u].file === pageFile(u)) &&
    Object.values(man.pages).every((e) => !HEX.test(e.file)),
    JSON.stringify(Object.values(man.pages).map((e) => e.file)));
  check("migration: exactly ONE report line through notify (rows moved too) + ZERO network",
    r.notes.length === 1 && r.notes[0].msg.includes("migrated 3 legacy dump filename(s)") &&
    r.notes[0].msg.includes("index rows moved: 3") &&
    r.log.length === 0,
    JSON.stringify({ notes: r.notes.map((n) => n.msg), log: r.log }));

  db = dbmod.openDb();
  const fRows = db.prepare("SELECT path FROM files ORDER BY path").all().map((x) => x.path);
  const cRows = db.prepare("SELECT file_path FROM chunks ORDER BY file_path").all().map((x) => x.file_path);
  const tRows = db.prepare("SELECT file_path FROM chunks_fts ORDER BY file_path").all().map((x) => x.file_path);
  const expectPaths = urls.map((u) => join(dumpL, pageFile(u)).replace(/\\/g, "/")).sort();
  check("migration: files + chunks + chunks_fts rows ALL moved to the readable path",
    JSON.stringify(fRows) === JSON.stringify(expectPaths) &&
    JSON.stringify(cRows) === JSON.stringify(expectPaths) &&
    JSON.stringify(tRows) === JSON.stringify(expectPaths),
    JSON.stringify({ fRows, cRows, tRows, expectPaths }));
  const idRows = db.prepare("SELECT id, chunk_content FROM chunks ORDER BY id").all();
  check("migration: chunks.id keeps the OLD-path digest + content untouched (no re-embed)",
    idRows.length === 3 && idRows.every((x) => x.chunk_content === "legacy chunk body") &&
    idRows.every((x) => urls.some((u) => x.id === `${createHash("sha256").update(oldPath(u)).digest("hex")}-1`)),
    JSON.stringify(idRows.map((x) => x.id)));
  check("migration: dump stays auto-tracked (folder-level tracking survives renames)",
    cfgL.trackedPaths.filter((p) => p === dumpL).length === 1,
    JSON.stringify(cfgL.trackedPaths));

  // ─ db.ts helper: ONE transaction — a PK conflict ANYWHERE in the batch must
  //   roll back the pair that came before it.
  ["swap/old.md", "swap/taken.md", "swap/x.md"].forEach(insFile);
  insChunk("swap-id-1", "swap/old.md");
  let threw = false;
  try {
    dbmod.migrateIndexedFilePaths(db, [
      { from: "swap/old.md", to: "swap/fresh.md" },  // would succeed alone
      { from: "swap/x.md", to: "swap/taken.md" },      // `to` exists → PK conflict
    ]);
  } catch { threw = true; }
  check("db helper: PK conflict anywhere rolls the WHOLE batch back (one transaction)",
    threw &&
    !!db.prepare("SELECT 1 x FROM files WHERE path = 'swap/old.md'").get() &&
    !db.prepare("SELECT 1 x FROM files WHERE path = 'swap/fresh.md'").get() &&
    db.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = 'swap/old.md'").get().c === 1 &&
    db.prepare("SELECT COUNT(*) c FROM chunks_fts WHERE file_path = 'swap/old.md'").get().c === 1,
    JSON.stringify({ threw, fresh: !!db.prepare("SELECT 1 x FROM files WHERE path = 'swap/fresh.md'").get() }));
  const applied = dbmod.migrateIndexedFilePaths(db, [{ from: "swap/old.md", to: "swap/fresh.md" }]);
  check("db helper: the same pair alone moves files + chunks + chunks_fts together",
    applied === 1 &&
    !!db.prepare("SELECT 1 x FROM files WHERE path = 'swap/fresh.md'").get() &&
    db.prepare("SELECT COUNT(*) c FROM chunks WHERE file_path = 'swap/fresh.md'").get().c === 1 &&
    db.prepare("SELECT COUNT(*) c FROM chunks_fts WHERE file_path = 'swap/fresh.md'").get().c === 1,
    JSON.stringify({ applied }));
  db.close();
}

// ─── 18. CRASH-WINDOW convergence: manifest+disk readable, rows still sha ──
// The interrupted-migration state: Phase D finished (files renamed on disk AND
// saveManifest() wrote the readable names) but the process died BEFORE the
// migrateIndexedFilePaths() transaction committed — files/chunks/chunks_fts
// still key the sha256-hex paths. The manifest no longer lists a single legacy
// name, so the manifest-driven phase has NOTHING to do: the database-driven
// phase must still converge all three tables, without renaming any file, and a
// second call must be a complete no-op.
{
  const dumpC = join(process.env.PI_RAG_DIR, "dump-crash");
  mkdirSync(dumpC, { recursive: true });
  const urlsC = [`${BASE}/a.html`, `${BASE}/b.html`, `${BASE}/noval.html`];
  const hex64C = (u) => `${createHash("sha256").update(u).digest("hex")}.html`;
  const legacyPathC = (u) => join(dumpC, hex64C(u)).replace(/\\/g, "/");
  const prefixC = `${dumpC.replace(/\\/g, "/")}/`;

  // Disk + manifest already readable (Phase D of the crashed run completed)…
  const pagesC = {};
  for (const u of urlsC) {
    const readable = pageFile(u);
    writeFileSync(join(dumpC, readable), `<html><body><h1>crash ${u}</h1></body></html>`);
    pagesC[u] = { file: readable, url: u, finalUrl: u, fetchedAt: "2026-01-01T00:00:00.000Z", size: 64, depth: 1 };
  }
  const manC = join(dumpC, ".mirror-manifest");
  const manBytesC = JSON.stringify({ updatedAt: "2026-01-01T00:00:00.000Z", pages: pagesC }, null, 2);
  writeFileSync(manC, manBytesC);

  // …but the TEMP-store rows (PI_RAG_DIR pinned at module top, never the live
  // rag.db) still key the OLD sha paths — the killed transaction's state.
  const dbmod = await import(new URL("../../db.ts", import.meta.url).href);
  const insFileC = (p) => db.prepare(
    "INSERT OR REPLACE INTO files(path,hash,chunks,indexed,size,embedded) VALUES (?,?,?,?,?,?)",
  ).run(p, "h", 1, "2026-01-01T00:00:00.000Z", 64, 1);
  const insChunkC = (id, p) => db.prepare(
    "INSERT OR REPLACE INTO chunks(id,file_path,chunk_content,line_start,line_end,chunk_hash,indexed_at,tokens) VALUES (?,?,?,?,?,?,?,?)",
  ).run(id, p, "crash chunk body", 1, 2, "ch", "2026-01-01T00:00:00.000Z", 4);
  let db = dbmod.openDb();
  for (const u of urlsC) {
    insChunkC(`${createHash("sha256").update(legacyPathC(u)).digest("hex")}-1`, legacyPathC(u));
    insFileC(legacyPathC(u));
  }
  db.close();

  const rowsOfC = (d, table) => d
    .prepare(`SELECT ${table === "files" ? "path" : "file_path"} AS p FROM ${table}`).all()
    .map((x) => x.p).filter((p) => p.startsWith(prefixC)).sort();
  const expectC = urlsC.map((u) => join(dumpC, pageFile(u)).replace(/\\/g, "/")).sort();
  const snapC = snap(dumpC);

  const cfgC = mkCfg({ mirrorSources: [BASE], mirrorDumpFolder: dumpC, mirrorDepth: 1 });
  const r1 = await run(cfgC, NO_UI); // non-interactive → ZERO network
  db = dbmod.openDb();
  const after1 = Object.fromEntries(["files", "chunks", "chunks_fts"].map((t) => [t, rowsOfC(db, t)]));
  db.close();
  check("crash-window: DATABASE phase converges files + chunks + chunks_fts despite an already-readable manifest",
    JSON.stringify(after1.files) === JSON.stringify(expectC) &&
    JSON.stringify(after1.chunks) === JSON.stringify(expectC) &&
    JSON.stringify(after1.chunks_fts) === JSON.stringify(expectC),
    JSON.stringify({ after1, expectC }));
  const snapAfter1 = snap(dumpC);
  check("crash-window: DB convergence renames NO file (names + mtimes frozen)",
    JSON.stringify(snapAfter1) === JSON.stringify(snapC),
    JSON.stringify({ before: Object.keys(snapC).sort(), after: Object.keys(snapAfter1).sort() }));
  check("crash-window: manifest bytes untouched (phase D had nothing to rename)",
    readFileSync(manC, "utf-8") === manBytesC);
  check("crash-window: exactly ONE notify — 'migrated 0 legacy dump filename(s) … rows moved: 3' — + ZERO network",
    r1.notes.length === 1 && r1.notes[0].msg.includes("migrated 0 legacy dump filename(s)") &&
    r1.notes[0].msg.includes("index rows moved: 3") &&
    r1.notes[0].msg.includes(`dump: ${dumpC}`) && r1.log.length === 0,
    JSON.stringify({ notes: r1.notes.map((n) => n.msg), log: r1.log }));
  db = dbmod.openDb();
  const idC = db.prepare("SELECT id, chunk_content, file_path FROM chunks").all()
    .filter((x) => x.file_path.startsWith(prefixC));
  db.close();
  check("crash-window: chunks.id keeps the OLD-path digest + content untouched (no re-embed)",
    idC.length === 3 && idC.every((x) => x.chunk_content === "crash chunk body") &&
    urlsC.every((u) => idC.some((x) => x.id === `${createHash("sha256").update(legacyPathC(u)).digest("hex")}-1`)),
    JSON.stringify(idC.map((x) => ({ id: x.id, p: x.file_path }))));

  // Second call: everything already converged → a COMPLETE no-op (no notify,
  // no row change, no file write, no manifest rewrite).
  const r2 = await run(cfgC, NO_UI);
  db = dbmod.openDb();
  const after2 = Object.fromEntries(["files", "chunks", "chunks_fts"].map((t) => [t, rowsOfC(db, t)]));
  db.close();
  check("crash-window: second call is a COMPLETE no-op (zero notes, rows/files/manifest unchanged)",
    r2.notes.length === 0 && r2.log.length === 0 &&
    JSON.stringify(after2) === JSON.stringify(after1) &&
    JSON.stringify(snap(dumpC)) === JSON.stringify(snapAfter1) &&
    readFileSync(manC, "utf-8") === manBytesC,
    JSON.stringify({ notes: r2.notes.map((n) => n.msg), log: r2.log, after2 }));
}

// ─── teardown ────────────────────────────────────────────────────────────────
rmSync(process.env.PI_RAG_DIR, { recursive: true, force: true });
if (failed) { console.log(`\n${failed}/${total} FAILED`); process.exitCode = 1; }
else console.log(`\n${total}/${total} checks passed`);