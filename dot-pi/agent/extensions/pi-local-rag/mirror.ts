/**
 * mirror.ts — HTML-MIRROR pre-step (the network sibling of the PDF→TXT pre-step).
 *
 * `mirrorSources` (seed URLs) are crawled — BFS over same-host `href` links up
 * to `mirrorDepth` — and every page is dumped as RAW HTML into
 * `mirrorDumpFolder`. The dump folder is auto-added to `config.trackedPaths`,
 * so the very file walk that follows this pre-step picks the pages up, where
 * chunking.ts extractText()'s Turndown branch converts them to Markdown like
 * any local .html file. No new command: the EXPLICIT DB-modifying build entry
 * points trigger this exactly where they already trigger convertPdfsForBuild|
 * convertPdfsForConfig (the age-triggered background refresh deliberately does
 * NOT — see the trigger policy below).
 *
 * Contract (v3 — VALIDATOR/DATE criterion; NO content digest anywhere, and no
 * age/oldness criterion anywhere either):
 *   - feature OFF (no sources or no dump folder) → returns "" SILENTLY;
 *   - NEVER throws, NEVER blocks a build: failures are reported with full
 *     context (URL, error/status, dump path) through `notify` and the build
 *     continues over whatever last-good dump contains — files are only ever
 *     added/overwritten, NEVER deleted, so an offline run keeps the pages;
 *   - UPDATE CRITERION = the ORIGINAL (server) file has been modified — decided
 *     ONLY from HTTP dates/validators and stored metadata, never by hashing any
 *     content (the whole point of v3: no long calculation process) and never by
 *     the age of a manifest entry, a dump file or the index database
 *     ("no automatic refetch"):
 *       · known page WITH a stored validator (ETag / Last-Modified) →
 *         conditional request (If-None-Match / If-Modified-Since):
 *         HTTP 304 = untouched (zero bytes written, mtime intact);
 *         HTTP 200 = STRING-compare the response validator against the stored
 *         one: equal → unchanged, NO write (whatever bytes arrived — a locally
 *         edited dump file is never stomped); different → the server confirms
 *         the original was modified → write that file (the build embeds it);
 *       · known page WITHOUT a comparable validator → O(1) byte-COUNT fallback:
 *         response byte length vs the size recorded in the manifest (integer
 *         compare, no digest, no re-read): different → update, equal → no
 *         write. LIMIT (documented): a remote change with the exact same byte
 *         count is the one thing this rule cannot see — accepted deliberately
 *         in exchange for zero digest computation;
 *       · unknown URL (frontier reached for the first time) → full fetch;
 *       · a known page NOT in this run's revalidation set is served from DISK
 *         for link discovery — zero network requests.
 *   - REVALIDATION SCOPE = `mirrorRevalidatePerRun`: 0 (default) = every known
 *     page each explicit run; N = round-robin budget, least-recently-validated
 *     first (scheduling only — validatedAt NEVER gates on elapsed time);
 *   - NETWORK GATE (no automatic refetch — ASK FIRST): nothing above is
 *     requested until a revalidation confirmation was given. Known pages = 0
 *     (first bootstrap) → the seed fetch runs WITHOUT asking; known pages ≥ 1
 *     → the caller must supply `opts.confirmRevalidate(count)`, which pops an
 *     interactive 2-row Yes/No (No = entry 0 = default, wording from
 *     revalidationPrompt(): real count, singular/plural, NEVER any duration).
 *     NO confirm function (non-interactive call sites: the rag_index tool,
 *     tests, print mode, background) or an answered No = ZERO network
 *     requests AND ZERO politeness sleeps for that run; link discovery keeps
 *     working by replaying the local dump (plain "disk" mode below) and the
 *     build proceeds on the files already on disk;
 *   - DUMP FILENAMES = the REFORMATTED link itself (pageFile: `<host>__<path
 *     with '/' → '~'>.html`, query/fragment stripped, forbidden Windows chars
 *     → "~", 180-char cap, `-<8 hex sha256(url)>` on collision); the legacy
 *     64-hex files migrate via migrateLegacyDumpNames()'s TWO independently
 *     idempotent phases — D (disk + manifest rename) always followed by B
 *     (DATABASE-driven row convergence, which also repairs a run killed
 *     between saveManifest() and the index-row transaction) — each
 *     failure-tolerant, never a build blocker;
 *   - TRIGGER POLICY: only EXPLICIT build entry points call this (index,
 *     refresh, rebuild, rag_index). The background refresh — which runs purely
 *     because the DATABASE is old — passes mirror:false, so oldness of the
 *     database can never drive a fetch;
 *   - politeness `mirrorDelayMs` applies to every network request (validator
 *     checks included); a circuit breaker aborts after 8 consecutive NETWORK
 *     failures (a server answering 4xx/5xx resets it) → offline run = keep the
 *     dump + one explanatory report line;
 *   - ONE summary line only when something CHANGED (updated / new / failed /
 *     non-html), silence after a routine all-unchanged pass — the pdf2text
 *     "nothing to do → no noise" rule.
 *
 * Trust/politeness boundaries: same-host-only link following (the host of
 * each seed), hard caps on pages (mirrorMaxPages), bytes/page (MAX_PAGE_BYTES)
 * and per-fetch time (FETCH_TIMEOUT_MS). SSRF pivot is blocked by the
 * same-host rule: a crawled page can only enqueue links on ITS OWN host, so a
 * hostile page can never steer the crawler at localhost/LAN — only the
 * user-provided seeds choose hosts.
 *
 * Known limits (documented, not silent): UTF-8 decoding only (charset from the
 * header ignored), href regex instead of a DOM parser (JS-rendered pages yield
 * only their static markup — same limitation as Turndown below), pages are
 * never pruned (a URL dropped from the crawl keeps its last dump), servers
 * that emit no validators cost one content download per explicit run and are
 * compared by byte COUNT only (a same-byte-count remote change is invisible to
 * the v3 criterion — the deliberate price of zero digest work), and one
 * in-process `running` guard
 * dedupes concurrent triggers (two separate pi processes would still race —
 * last manifest write wins, no corruption).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { RagConfig } from "./config.ts";
import { saveConfig } from "./config.ts";
import { SKIP_DIRS } from "./constants.ts";
import { isExcludedByConfig, normalizePath } from "./chunking.ts";
import { openDb, migrateIndexedFilePaths } from "./db.ts";
import { getRagDir, dbFile } from "./store.ts";

export type MirrorNotify = (msg: string, level?: "info" | "warning" | "error") => void;

/** Manifest filename: a dotfile with NO allowed extension → extname() is ""
 *  and collectFiles() can never index our own metadata into the corpus. */
const MANIFEST_NAME = ".mirror-manifest";
const FETCH_TIMEOUT_MS = 15_000;
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_LISTED_FAILURES = 3;
/** Circuit breaker: this many NETWORK-level failures in a row (no response at
 *  all) aborts the pass — HTTP 4xx/5xx answers reset it (the server is alive). */
const MAX_CONSECUTIVE_FAILS = 8;
const UA = "pi-local-rag-mirror/1.0 (pi-coding-agent local index; polite)";
const HREF_RE = /\bhref\s*=\s*(["'])([^"'<>]+)\1/gi;
// Pathnames that are never an HTML page — skipped BEFORE any network request.
const NON_HTML_EXT = /\.(png|jpe?g|gif|webp|ico|svg|css|js|mjs|cjs|woff2?|ttf|eot|otf|mp[34]|ogg|webm|zip|gz|tgz|xz|tar|exe|dll|bin)$/i;

interface ManifestEntry {
  file: string;        // pageFile(url) inside the dump folder = the readable
                       // host__path~… name (identity only, never an update
                       // signal — no CONTENT is ever digested)
  url: string;         // canonical request URL (fragment stripped)
  finalUrl: string;    // URL after redirects (link resolution base)
  fetchedAt: string;   // ISO — last CONTENT download (diagnostics only, NEVER a gate)
  size: number;        // byte length of the SERVER representation — the O(1)
                       // fallback signal when no validator is comparable
  depth: number;
  etag?: string;          // response validator → If-None-Match on revalidation
  lastModified?: string;  // response validator → If-Modified-Since on revalidation
  validatedAt?: string;   // ISO — round-robin ORDER for mirrorRevalidatePerRun
                          // (scheduling only; a stale validatedAt provokes a
                          // CONDITIONAL check, never an age-based refetch)
}
interface Manifest { updatedAt: string; pages: Record<string, ManifestEntry>; }

/** In-process re-entrancy guard: a trigger arriving while a crawl is running
 *  reuses the in-flight run (returns the dump path immediately, no double
 *  fetch, no second summary line). */
let running = false;
/** Dump-folder walkability warnings are one-shot per path per process — the
 *  pre-step runs on several triggers and must not spam the same warning. */
const warnedPaths = new Set<string>();

/** Readable, deterministic dump filename for a URL — the REFORMATTED LINK:
 *  `<host>__<path with '/' joined by '~'>` + ".html", e.g.
 *  https://3mah.github.io/fedoo-docs/stable/contact.html
 *    → 3mah.github.io__fedoo-docs~stable~contact.html
 *  Rules (all asserted in tests/smoke/run-mirror.mjs):
 *  - query and fragment are stripped FIRST (they never reach the server);
 *  - forbidden Windows filename chars (<>:"/\\|?*) and control chars → "~"
 *    (a port colon too: 127.0.0.1:8080 → 127.0.0.1~8080);
 *  - empty path segments (leading, trailing slash, "//") are dropped, so
 *    …/stable/ → host__…~stable.html;
 *  - the WHOLE name is capped at 180 chars — the PATH part is truncated, the
 *    host is kept; ".html" is appended only when the name does not already end
 *    with it (paths like /contact.html keep their single extension);
 *  - uniqueness PER URL: `taken` maps lowercased names → owning URL, so a name
 *    already claimed by ANOTHER url — including the case-insensitive collisions
 *    Windows would merge — gets `-<8 hex sha256(url)>` inserted before
 *    ".html" (path re-truncated to keep the 180 cap); the full 64-hex digest
 *    name is the last-resort fallback. Callers CLAIM the returned name with
 *    `taken.set(name.toLowerCase(), url)`.
 *  Name computation only — the update criterion never hashes any content. */
const FORBIDDEN_FILE_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const PAGE_FILE_MAX = 180;
const PAGE_FILE_EXT = ".html";
/** Old opaque scheme — exactly what migrateLegacyDumpNames() migrates away. */
const LEGACY_PAGE_FILE = /^[0-9a-f]{64}\.html$/;
const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");
const sanitizeFilePart = (s: string): string => s.replace(FORBIDDEN_FILE_CHARS, "~");

export function pageFile(url: string, taken?: ReadonlyMap<string, string>): string {
  let host = "";
  let path = "";
  try {
    const u = new URL(url);        // normalizes host case; ?query/#fragment excluded
    host = u.host;
    path = u.pathname;
  } catch {
    // Defensive: crawl() only feeds canonical()ed URLs — degrade to a textual
    // query/fragment strip instead of ever throwing.
    const cut = url.split(/[?#]/)[0];
    const at = cut.indexOf("://");
    const rest = at >= 0 ? cut.slice(at + 3) : cut;
    const slash = rest.indexOf("/");
    host = slash >= 0 ? rest.slice(0, slash) : rest;
    path = slash >= 0 ? rest.slice(slash) : "";
  }
  const cleanHost = sanitizeFilePart(host);
  // "/" segments joined by "~"; empty segments (leading / trailing slash)
  // dropped — filter(Boolean) does both.
  const pathPart = path.split("/").filter(Boolean).map(sanitizeFilePart).join("~");
  const stem = (pathPart.length ? `${cleanHost}__${pathPart}` : cleanHost)
    .slice(0, PAGE_FILE_MAX - PAGE_FILE_EXT.length);
  const name = stem.toLowerCase().endsWith(PAGE_FILE_EXT) ? stem : stem + PAGE_FILE_EXT;
  if (!taken) return name;
  const holder = taken.get(name.toLowerCase());
  if (holder === undefined || holder === url) return name;
  // Collision (incl. Windows case-insensitivity) → -<8 hex> before ".html".
  const suffix = `-${sha256hex(url).slice(0, 8)}`;
  const head = name.slice(0, name.length - PAGE_FILE_EXT.length)
    .slice(0, PAGE_FILE_MAX - PAGE_FILE_EXT.length - suffix.length);
  const cand = `${head}${suffix}${PAGE_FILE_EXT}`;
  const holder2 = taken.get(cand.toLowerCase());
  if (holder2 === undefined || holder2 === url) return cand;
  return `${sha256hex(url)}${PAGE_FILE_EXT}`; // last resort: full digest, unique per URL
}

/** Thousands-grouped digit string — "2197" → "2,197" (no ICU locale dependence). */
const groupDigits = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** The ONE revalidation-confirmation message: the REAL count, singular for 1
 *  page, plural otherwise, and NEVER any time/duration/estimate hint (user
 *  rule). Pure so the mirror harness can pin all three properties. */
export function revalidationPrompt(knownCount: number): string {
  return knownCount === 1
    ? "Revalidate 1 mirrored page from the network?"
    : `Revalidate ${groupDigits(knownCount)} mirrored pages from the network?`;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
/** Hand-edited config garbage (a string/null where a number belongs) must
 *  degrade to the default, never to NaN limits that silently disable the walk. */
const num = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) ? v : d);

/** Full-context error text for the report line: message PLUS the fetch `cause`
 *  chain (Node reports connection failures as `TypeError: fetch failed` with
 *  the real reason — ECONNREFUSED/ENOTFOUND — only in `cause`). */
function errText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  let s = `${err.name}: ${err.message}`;
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    // Node wraps connection failures as TypeError("fetch failed", {
    // cause: AggregateError([...]) }) — the real reason (ECONNREFUSED etc.)
    // lives in cause.errors[], not in any message up the chain.
    const inner = (cause as { errors?: unknown }).errors;
    if (Array.isArray(inner) && inner.length && inner[0] instanceof Error) {
      const first = inner[0];
      const code = (first as { code?: string }).code;
      s += ` (cause: ${first.name}: ${first.message}${code ? ` [${code}]` : ""}${inner.length > 1 ? ` +${inner.length - 1} more` : ""})`;
    } else {
      const code = (cause as { code?: string }).code;
      s += ` (cause: ${cause.name}: ${cause.message}${code ? ` [${code}]` : ""})`;
    }
  } else if (cause !== undefined) {
    s += ` (cause: ${String(cause)})`;
  }
  return s;
}

/** Canonical URL key: fragment dropped (it never reaches the server), everything
 *  else kept — `new URL()` already normalizes host case, default ports and the
 *  root slash so one page has exactly one key. */
function canonical(raw: string, base?: string): string | null {
  try {
    const u = base ? new URL(raw, base) : new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch { return null; }
}

/** Read the sidecar manifest; a missing/corrupt one degrades to an empty
 *  manifest (existing dump files are untouched — they are re-registered only
 *  when their page is re-fetched, as newborns without validators). */
function loadManifest(dump: string, notify?: MirrorNotify): Manifest {
  const p = join(dump, MANIFEST_NAME);
  if (!existsSync(p)) return { updatedAt: new Date().toISOString(), pages: {} };
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as Manifest;
    if (parsed && typeof parsed === "object" && parsed.pages && typeof parsed.pages === "object") return parsed;
    notify?.(`[rag] mirror manifest unreadable (wrong shape) at ${p} — starting from an empty manifest; existing dump files are kept`, "warning");
  } catch (err) {
    notify?.(`[rag] mirror manifest unreadable at ${p} (${err instanceof Error ? err.message : String(err)}) — starting from an empty manifest; existing dump files are kept`, "warning");
  }
  return { updatedAt: new Date().toISOString(), pages: {} };
}

function saveManifest(dump: string, manifest: Manifest): void {
  manifest.updatedAt = new Date().toISOString();
  const p = join(dump, MANIFEST_NAME);
  const tmp = `${p}.tmp`; // atomic replace: a killed run must not truncate the manifest
  writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  renameSync(tmp, p);
}

/** Extract same-host page links from the RAW html (the dump file itself —
 *  Turndown output would lose relative hrefs, and it strips nav/footer links). */
function extractLinks(html: string, base: string, seedHost: string): string[] {
  const out = new Set<string>();
  let m: RegExpExecArray | null;
  HREF_RE.lastIndex = 0;
  while ((m = HREF_RE.exec(html)) !== null) {
    const abs = canonical(m[2], base);
    if (!abs) continue;                       // mailto:/javascript:/other scheme
    if (new URL(abs).host !== seedHost) continue; // same-host boundary
    if (NON_HTML_EXT.test(new URL(abs).pathname)) continue;
    out.add(abs);
  }
  return [...out];
}

/** One network request → conditional revalidation or full content. Throws with
 *  FULL context on any failure — the caller records the message, never lets it
 *  escape. `v` present: conditional headers are sent; a matching ETag /
 *  Last-Modified yields `{ notModified: true }` (HTTP 304) with NO body. */
async function fetchPage(url: string, v?: { etag?: string; lastModified?: string }): Promise<
  { notModified: true; etag?: string; lastModified?: string } |
  { html: string; finalUrl: string; bytes: number; etag?: string; lastModified?: string } |
  { notHtml: string }> {
  const headers: Record<string, string> = {
    "user-agent": UA,
    accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
  };
  if (v?.etag) headers["if-none-match"] = v.etag;
  if (v?.lastModified) headers["if-modified-since"] = v.lastModified;
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers,
  });
  const etag = res.headers.get("etag") || undefined;
  const lastModified = res.headers.get("last-modified") || undefined;
  if (res.status === 304) return { notModified: true, etag, lastModified };
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText || ""}`.trim());
  const ctype = (res.headers.get("content-type") || "").toLowerCase();
  if (ctype && !ctype.includes("text/html") && !ctype.includes("application/xhtml")) {
    return { notHtml: `content-type ${ctype.split(";")[0]}` };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_PAGE_BYTES) return { notHtml: `too large (${buf.length} bytes > ${MAX_PAGE_BYTES})` };
  return { html: buf.toString("utf8"), finalUrl: res.url || url, bytes: buf.length, etag, lastModified };
}

/** Warn ONCE per path when the dump folder would be invisible to the file walk
 *  that must consume it (mirror configured but nothing indexable would happen). */
function warnUnwalkable(dump: string, cfg: RagConfig, notify?: MirrorNotify): void {
  const base = basename(dump);
  let reason = "";
  if (SKIP_DIRS.has(base)) reason = `folder name "${base}" is in SKIP_DIRS (the file walk skips it)`;
  else if (base.startsWith(".")) reason = `folder name "${base}" starts with "." (the file walk skips dot-directories)`;
  else if (cfg.excludePatterns.length && isExcludedByConfig(dump, [dump], cfg.excludePatterns)) reason = `path is matched by excludePatterns ${JSON.stringify(cfg.excludePatterns)}`;
  if (reason && !warnedPaths.has(dump)) {
    warnedPaths.add(dump);
    notify?.(`[rag] mirror dump folder ${dump} will NOT be indexed: ${reason} — choose another location or remove the pattern (pages ARE being fetched there)`, "warning");
  }
}

/**
 * Interactive revalidation confirmation: called ONLY when at least one known
 * page would be revalidated, with the REAL count (wording in
 * revalidationPrompt()). Resolve `true` = Yes (network allowed, current
 * conditional-fetch behavior unchanged), anything else — No, cancel, a
 * throwing/missing UI — = zero network for the run. Callers that pass no
 * confirm function are non-interactive by definition (rag_index tool,
 * background path, tests, print mode) and therefore default to No WITHOUT
 * ever showing a popup.
 */
export interface MirrorPrepOptions {
  confirmRevalidate?: (knownCount: number) => Promise<boolean> | boolean;
}

/** Legacy dump-name migration — TWO independently-idempotent phases:
 *
 *  Phase D (disk + manifest): the manifest-driven loop — every manifest entry
 *  still named with the old opaque `<sha256(url).html>` scheme (LEGACY_PAGE_FILE)
 *  gets its dump file renamed to the readable pageFile(url) form and the entry
 *  follows through ONE atomic saveManifest. May early-return: nothing legacy in
 *  the manifest → nothing to rename. A rename failure keeps THAT entry legacy
 *  for the next run.
 *
 *  Phase B (database convergence): ALWAYS attempted when a database exists and
 *  driven by the DATABASE, never by the manifest, because the manifest-driven
 *  early return used to make the crash window unreachable: a run killed between
 *  saveManifest() (readable names on disk AND in the manifest) and the
 *  migrateIndexedFilePaths() transaction leaves files/chunks/chunks_fts still
 *  keying the sha256-hex paths — and no later run (not even --force) ever
 *  converged them, so the next plain rebuild saw every readable file as NEW and
 *  re-embedded the whole dump. B closes that window itself: select files.path
 *  rows under the normalized dump dir whose basename still matches
 *  LEGACY_PAGE_FILE, derive each target from the manifest entry of the SAME url
 *  — legacy basename = `sha256hex(url) + PAGE_FILE_EXT`, built from the very
 *  helper/consts this file always used for that scheme so the derivation cannot
 *  drift — and push every pair that actually differs through db.ts
 *  migrateIndexedFilePaths (ONE transaction: files, chunks and chunks_fts
 *  together; content, vectors and chunks.id untouched = zero re-embedding).
 *  No legacy rows / no differing target → no write; no rag.db on disk → not
 *  even opened (openDb would CREATE one).
 *
 *  Each phase is idempotent on its own (a re-run finds nothing to do) and the
 *  whole function is failure-tolerant: an index-DB failure only warns through
 *  notify() and NEVER throws into the build around it — and because phase B
 *  keys off the database itself, every later mirror pre-step retries the
 *  convergence until the rows match (no --force, no manual repair). */
function migrateLegacyDumpNames(dump: string, notify?: MirrorNotify): void {
  if (!existsSync(dump)) return;
  const manifest = loadManifest(dump, notify);

  // ── Phase D — disk + manifest. An early return is legal HERE (nothing
  //    legacy to rename) but must not gate phase B — see below. ──
  const legacy = Object.values(manifest.pages).filter(e => e.file && LEGACY_PAGE_FILE.test(e.file));
  let changedEntries = 0; // manifest names actually updated = the one condition for saveManifest
  let movedFiles = 0;
  if (legacy.length > 0) {
    // Collision registry = every CURRENT name mapped to its url (only other
    // entries could claim one — desktop crashes between rename and manifest
    // save leave legacy manifest names whose TARGETS already exist on disk,
    // which is exactly the idempotent retry path below).
    const taken = new Map<string, string>();
    for (const e of Object.values(manifest.pages)) if (e.file) taken.set(e.file.toLowerCase(), e.url);
    for (const e of legacy) {
      const to = pageFile(e.url, taken);
      taken.set(to.toLowerCase(), e.url);
      try {
        const src = join(dump, e.file);
        const dst = join(dump, to);
        if (existsSync(src) && !existsSync(dst)) { // nothing present → name-only update below
          renameSync(src, dst);
          movedFiles++;
        }
        changedEntries++;
        e.file = to;
      } catch (err) {
        // Keep THIS entry legacy (its target stays registered) → retried next run.
        notify?.(`[rag] mirror — could not rename ${e.file} → ${to} under ${dump} (${errText(err)}) — kept under the old name, retried on the next run`, "warning");
      }
    }
    if (changedEntries > 0) saveManifest(dump, manifest); // atomic (write-tmp + rename), same helper as the crawl
  }

  // ── Phase B — DATABASE convergence. Runs even when phase D had nothing to
  //    do (manifest already readable): files.path is the path authority here,
  //    so the killed-run state above heals on THIS run instead of turning the
  //    whole dump into 2,197 "new" re-embeds. The rag.db file is checked
  //    BEFORE openDb — openDb would CREATE an empty store. Failure-tolerant:
  //    any error only warns (below) and never escapes. ──
  let movedRows = 0;
  try {
    const ragDir = getRagDir();
    if (existsSync(dbFile(ragDir))) {
      const db = openDb(ragDir);
      try {
        const prefix = `${normalizePath(dump)}/`;
        // LIKE is only a case-insensitive PREFIX pre-filter (a `%`/`_` in the
        // dump path may over-match) — the exact startsWith + the legacy-shape
        // regex below are what decide membership.
        const rows = db.prepare("SELECT path FROM files WHERE path LIKE ?").all(`${prefix}%`) as Array<{ path: string }>;
        // sha256hex(url) + PAGE_FILE_EXT → the manifest's CURRENT file for it
        // (the manifest no longer lists legacy names — phase D or the crashed
        // run already rewrote them — so targets come from the entry's url).
        const targets = new Map<string, string>();
        for (const e of Object.values(manifest.pages)) if (e.file) targets.set(sha256hex(e.url) + PAGE_FILE_EXT, e.file);
        const pairs: Array<{ from: string; to: string }> = [];
        for (const row of rows) {
          const p = row.path;
          if (!p.startsWith(prefix) || !LEGACY_PAGE_FILE.test(basename(p))) continue;
          const to = targets.get(basename(p));
          if (!to || LEGACY_PAGE_FILE.test(to)) continue; // no manifest entry for that url / target still legacy → next run
          const normalized = normalizePath(join(dump, to));
          if (normalized !== p) pairs.push({ from: p, to: normalized }); // target unchanged → no wasted UPDATE
        }
        if (pairs.length > 0) movedRows = migrateIndexedFilePaths(db, pairs);
      } finally { db.close(); }
    }
  } catch (err) {
    notify?.(`[rag] mirror — index rows still keyed by the legacy dump names were NOT converged (${errText(err)}) — store: ${getRagDir()} — the dump files themselves are fine; the next mirror pre-step (/rag index, refresh or rebuild) retries this database-driven convergence automatically until the rows match — no --force needed`, "warning");
  }
  if (movedFiles > 0 || movedRows > 0) {
    notify?.(`[rag] mirror — migrated ${movedFiles} legacy dump filename(s) to readable form (index rows moved: ${movedRows}) — dump: ${dump}`, "info");
  }
}

/**
 * THE shared pre-step — call it wherever convertPdfsForBuild|convertPdfsForConfig
 * runs on an EXPLICIT build entry point, BEFORE the file walk. Returns the
 * resolved dump folder (so an index-this-path entry point can union its files
 * into the build) or "" when the feature is off / a run is in flight.
 *
 * `opts.confirmRevalidate` is the NETWORK GATE (header contract): omitted →
 * non-interactive → zero network, no popup, local disk replay only (still
 * never throws, still auto-tracks the dump folder).
 */
export async function mirrorPrepStep(
  cfg: RagConfig,
  notify?: MirrorNotify,
  opts?: MirrorPrepOptions,
): Promise<string> {
  const sources = (cfg.mirrorSources ?? []).map(s => String(s ?? "").trim()).filter(Boolean);
  const dumpRaw = String(cfg.mirrorDumpFolder ?? "").trim();
  if (!sources.length || !dumpRaw) return ""; // feature off → totally silent
  const dump = resolve(dumpRaw);               // same resolve() semantics as /rag index paths
  if (running) return dump;                    // concurrent trigger → reuse the in-flight run
  running = true;
  try {
    // Legacy filename migration first: two independently-idempotent phases —
    // D (disk/manifest rename) + B (DATABASE-driven row convergence, which is
    // what self-heals a run killed between saveManifest() and the index-row
    // transaction). Local-only, failure-tolerant — its own warns route through
    // notify, it never throws into crawl.
    try { migrateLegacyDumpNames(dump, notify); }
    catch (err) {
      notify?.(`[rag] mirror — legacy filename migration skipped (${errText(err)}) — build continues on the existing names`, "warning");
    }
    await crawl(cfg, sources, dump, notify, opts);
    return dump;
  } catch (err) {
    // Defensive: crawl() already contains every known failure path, this guard
    // guarantees the build NEVER inherits a mirror exception.
    notify?.(
      `[rag] mirror FAILED unexpectedly — dump left untouched at ${dump} — ${errText(err)}` +
      ` | sources: ${sources.join(", ")}`,
      "error",
    );
    return dump; // last good dump (if any) still feeds this build
  } finally {
    running = false;
  }
}

async function crawl(cfg: RagConfig, sources: string[], dump: string, notify?: MirrorNotify, opts?: MirrorPrepOptions): Promise<void> {
  mkdirSync(dump, { recursive: true });
  warnUnwalkable(dump, cfg, notify);

  const manifest = loadManifest(dump, notify);
  // Unique-name registry for pageFile(): every manifest name → its owning url,
  // so a NEW fetch that sanitizes onto an already-claimed name gets the
  // -<8 hex> collision suffix instead of overwriting a neighbour's dump file.
  const taken = new Map<string, string>();
  for (const e of Object.values(manifest.pages)) if (e.file) taken.set(e.file.toLowerCase(), e.url);
  const maxPages = Math.max(1, Math.floor(num(cfg.mirrorMaxPages, 50)));
  const depthCap = Math.max(0, Math.floor(num(cfg.mirrorDepth, 1)));
  const delayMs = Math.max(0, num(cfg.mirrorDelayMs, 300));
  const revalCap = Math.max(0, Math.floor(num(cfg.mirrorRevalidatePerRun, 0)));

  // Revalidation set for THIS run: known pages whose dump file still exists,
  // least-recently-validated first (pure round-robin ordering — validatedAt is
  // never compared against the clock), 0 = all of them.
  const known = Object.values(manifest.pages).filter(e => e.file && existsSync(join(dump, e.file)));
  known.sort((a, b) => Date.parse(a.validatedAt ?? "1970-01-01") - Date.parse(b.validatedAt ?? "1970-01-01"));
  const revalidate = new Set((revalCap > 0 ? known.slice(0, revalCap) : known).map(e => e.url));
  const totalKnown = known.length;

  // ── NETWORK GATE: NEVER refetch implicitly — ASK FIRST. 0 known pages =
  // first bootstrap → the seed fetch runs without asking; otherwise network
  // needs an explicit Yes. No confirm function (non-interactive caller) or a
  // failed/rejected confirmation = No: ZERO requests and ZERO politeness
  // sleeps this run, while discovery continues from the local dump below. The
  // popup itself (2-row select + wording) lives in the caller — only the
  // COUNT travels through the confirmation function.
  let network = false;
  if (totalKnown === 0) {
    network = true; // nothing to revalidate → bootstrap is allowed unasked
  } else if (opts?.confirmRevalidate) {
    try {
      network = (await opts.confirmRevalidate(revalidate.size)) === true;
    } catch (err) {
      notify?.(`[rag] mirror — revalidation confirmation failed (${errText(err)}) — no network requests this run, continuing from disk`, "warning");
      network = false;
    }
  }

  // BFS frontier: seeds at depth 0, one host per seed (same-host boundary).
  interface Item { url: string; depth: number; seedHost: string; base: string }
  const queue: Item[] = [];
  for (const raw of sources) {
    const url = canonical(raw);
    if (!url) { notify?.(`[rag] mirror source is not a valid http(s) URL: ${raw} — skipped (sources: ${sources.length})`, "warning"); continue; }
    queue.push({ url, depth: 0, seedHost: new URL(url).host, base: url });
  }
  const seen = new Set<string>();
  // Seed the REVALIDATION set into the queue directly: scheduled pages must be
  // revalidated even when their parent fetch cannot run (offline/parse dead),
  // so an outage trips the circuit breaker after MAX_CONSECUTIVE_FAILS instead
  // of silently ending after the seed alone. Seeds come first; link discovery
  // below only ADDS frontier the manifest does not know yet (known pages found
  // that way but out of this run's set are replayed from disk — mode "disk").
  for (const url of revalidate) {
    const e = manifest.pages[url];
    let host: string;
    try { host = new URL(url).host; } catch { continue; }
    queue.push({ url, depth: e.depth, seedHost: host, base: e.finalUrl || url });
  }

  let updated = 0, added = 0, checked = 0, disk = 0, notHtml = 0;
  let consecutiveFails = 0, aborted = false, dirty = false;
  const failures: string[] = [];
  let pagesVisited = 0;

  while (queue.length > 0 && pagesVisited < maxPages && !aborted) {
    const item = queue.shift()!;
    if (seen.has(item.url)) continue;
    seen.add(item.url);

    const entry = manifest.pages[item.url];
    const storedFile = entry ? join(dump, entry.file) : "";
    const stored = !!entry && existsSync(storedFile);
    // disk = known (scheduled or not) → replay from DISK (zero network),
    // revalidate = scheduled AND confirmed → conditional request ·
    // fetch = unknown URL/lost file on a CONFIRMED run (full GET, no validator) ·
    // skip = unknown URL on a run without network permission (waits).
    const mode: "disk" | "revalidate" | "fetch" | "skip" = !stored
      ? (network ? "fetch" : "skip")
      : network && revalidate.has(item.url) ? "revalidate" : "disk";
    if (mode === "skip") continue; // network not confirmed — no request, no sleep, no discovery possible

    let html: string;
    let finalUrl: string;
    if (mode === "disk") {
      // Not scheduled this run → replay links from DISK (identical discovery,
      // zero requests, nothing gets rewritten).
      html = readFileSync(storedFile, "utf-8");
      finalUrl = entry!.finalUrl || item.url;
      disk++;
      pagesVisited++;
    } else {
      if (NON_HTML_EXT.test(new URL(item.url).pathname)) continue;
      let res: Awaited<ReturnType<typeof fetchPage>>;
      try {
        res = await fetchPage(
          item.url,
          mode === "revalidate" && entry ? { etag: entry.etag, lastModified: entry.lastModified } : undefined,
        );
      } catch (err) {
        const isHttp = err instanceof Error && /^HTTP \d/.test(err.message);
        failures.push(`${item.url} — ${errText(err)}`);
        if (isHttp) {
          consecutiveFails = 0; // the server answered — this is not an outage
        } else {
          consecutiveFails++;
          if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
            aborted = true;
            failures.push(`revalidation aborted after ${consecutiveFails} consecutive network failures — network unreachable, keeping the last good dump`);
          }
        }
        continue;
      }
        consecutiveFails = 0;
      if (delayMs > 0) await sleep(delayMs); // politeness gap between NETWORK requests only

      if ("notModified" in res) {
        // HTTP 304: the ORIGINAL file is confirmed unchanged → write NOTHING
        // (bytes, hash and mtime exactly as they are), never triggered by age.
        checked++;
        dirty = true;
        if (entry) {
          entry.validatedAt = new Date().toISOString();
          if (res.etag) entry.etag = res.etag;
          if (res.lastModified) entry.lastModified = res.lastModified;
        } else if (!stored) {
          continue; // pathological 304 without a stored copy → nothing to replay
        }
        html = readFileSync(storedFile, "utf-8");
        finalUrl = entry!.finalUrl || item.url;
        pagesVisited++;
      } else if ("notHtml" in res) {
        notHtml++;
        continue;
      } else {
        let file = entry?.file;
        if (!file) { // first-time page (or a pre-v1 entry) → readable, unique name
          file = pageFile(item.url, taken);
          taken.set(file.toLowerCase(), item.url);
        }
        const existed = !!entry && existsSync(join(dump, file));
        // UPDATE CRITERION (v3): NO content is ever digested — pure header
        // string equality first (ETag → Last-Modified), else the O(1) byte
        // COUNT of this response vs the size recorded in the manifest
        // (statSync only for manifests written before the size field existed —
        // written back after one pass).
        let unchangedByServer: boolean;
        if (entry?.etag && res.etag) unchangedByServer = entry.etag === res.etag;
        else if (entry?.lastModified && res.lastModified) unchangedByServer = entry.lastModified === res.lastModified;
        else {
          const recorded = entry?.size ?? (existed ? statSync(join(dump, file)).size : -1);
          unchangedByServer = existed && recorded === res.bytes;
        }
        const changed = !entry || !existed || !unchangedByServer;
        if (changed) {
          // NEW page, or an ORIGINAL the server reports as modified — the only
          // two reasons a file is ever written (judged without reading or
          // hashing a single content byte).
          writeFileSync(join(dump, file), res.html);
          if (mode === "revalidate") updated++;
          else added++;
        } else {
          checked++; // server confirmed unchanged → no write (local edit lives)
        }
        manifest.pages[item.url] = {
          file, url: item.url, finalUrl: res.finalUrl,
          fetchedAt: new Date().toISOString(),
          size: changed ? res.bytes : entry?.size ?? res.bytes,
          depth: item.depth,
          etag: res.etag ?? entry?.etag,
          lastModified: res.lastModified ?? entry?.lastModified,
          validatedAt: new Date().toISOString(),
        };
        dirty = true;
        html = res.html;
        finalUrl = res.finalUrl;
        pagesVisited++;
      }
    }

    // Enqueue discovered links for the next depth level.
    if (item.depth < depthCap) {
      for (const link of extractLinks(html, finalUrl, item.seedHost)) {
        if (!seen.has(link)) queue.push({ url: link, depth: item.depth + 1, seedHost: item.seedHost, base: finalUrl });
      }
    }
  }

  if (dirty) saveManifest(dump, manifest);

  // Auto-track: this is what makes the dump folder part of EVERY later walk
  // (refresh / rebuild / background refresh) and of the grep child's corpus.
  if (!cfg.trackedPaths.includes(dump)) {
    cfg.trackedPaths.push(dump);
    saveConfig(cfg);
  }

  // Reporting: something CHANGED or FAILED → ONE line (+ capped failure detail
  // with the WHY for each URL). A routine pass where every server confirmed
  // "unchanged" is SILENT (the pdf2text noise rule — checks without findings
  // are not build noise).
  if (updated === 0 && added === 0 && failures.length === 0 && notHtml === 0) return;
  const level: "info" | "warning" = failures.length > 0 ? "warning" : "info";
  const urlFails = aborted ? failures.slice(0, -1) : failures;
  const abortNote = aborted ? ` [${failures[failures.length - 1]}]` : "";
  const detail = (urlFails.length || abortNote)
    ? ` — failed: ${urlFails.slice(0, MAX_LISTED_FAILURES).join("; ")}` +
      (urlFails.length > MAX_LISTED_FAILURES ? ` (+${urlFails.length - MAX_LISTED_FAILURES} more)` : "") +
      abortNote
    : "";
  const notHtmlPart = notHtml > 0 ? `, ${notHtml} non-html skipped` : "";
  const revalPart = totalKnown > 0
    ? ` · revalidated ${checked + updated}/${totalKnown}${revalCap > 0 ? ` (≤${revalCap}/run)` : ""}`
    : "";
  notify?.(
    `[rag] mirror — ${updated} updated, ${added} new, ${checked} unchanged${notHtmlPart}, ${failures.length} failed` +
    `${revalPart} · depth ≤${depthCap}, ${pagesVisited}/${maxPages} pages${disk > 0 ? ` (${disk} from disk, no network)` : ""} · dump: ${dump}${detail}`,
    level,
  );
}