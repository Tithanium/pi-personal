import { existsSync, readFileSync, readdirSync, statSync, mkdtempSync, rmSync, writeFileSync, openSync, closeSync, readSync, promises as fsPromises } from "node:fs";
import { extname, basename, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import ignore from "ignore";
import { BINARY_DOC_EXTS, DAT_MAX_BYTES, BINARY_DOC_MAX_BYTES, TEXT_MAX_BYTES, TEXT_NUL_SNIFF_BYTES, SKIP_DIRS } from "./constants.ts";
import { loadConfig, resolveExtensions, type RagConfig } from "./config.ts";
import { ragEcho, ragTuiActive, ragQuiet } from "./ragTerminal.ts";

const yield_ = () => new Promise<void>(r => setTimeout(r, 0));

// TUI rule (ragTerminal): while the interactive TUI is live, NO raw stdout/
// stderr — a progress row paints INTO THE PROMPT SPACE. In print/child modes
// the newline-free overwrite row is kept exactly as before.
function stderrProgress(msg: string) { if (ragTuiActive()) return; process.stderr.write(`\r\x1b[2K${msg}`); }

export function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex").slice(0, 12);
}

/**
 * Normalize a file path to forward slashes — the index's stable path identity.
 * The index keys `files.path` on this exact string, so every path entering the
 * pipeline (collectors, indexFiles, rebuild diff, build prune) must be in this
 * form or the same file appears under two spellings (`C:\a` vs `C:/a`) and the
 * incremental hash-skip silently re-embeds it on every run.
 */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

// ─── Phase A binary-file guard ───────────────────────────────────────────────
// Guards ONLY the allowed-TEXT-ext branch of `acceptable` (both walkers share
// the one module-level predicate below): BINARY_DOC_EXTS files (.docx — read
// through extraction libraries) are legitimately binary and must NEVER be
// NUL-sniffed or text-size-capped. Motivating bug: the 271,581,184-byte ANSYS
// result file `.../td-27/Hot_Rolling_Model.rst` (reStructuredText-extension
// collision) was decoded as UTF-8 into 10,568 garbage chunks (~402 MB).

/** Paths already reported by warnSkippedBinary — exactly ONE warning line per distinct path. */
const _warnedSkipped = new Set<string>();

/**
 * One deduped warning per distinct rejected path, format pinned by the
 * Phase-A contract: `RAG skipped binary-looking file <absolute path> (<reason>)`.
 * Routed through ragEcho so an interactive TUI never gets raw stderr.
 */
function warnSkippedBinary(fp: string, reason: string): void {
  const abs = normalizePath(resolve(fp));
  if (_warnedSkipped.has(abs)) return;
  _warnedSkipped.add(abs);
  ragEcho(undefined, `RAG skipped binary-looking file ${abs} (${reason})`, "warning");
}

/**
 * True when a NUL byte occurs in the first TEXT_NUL_SNIFF_BYTES bytes — a
 * cheap binary fingerprint (one open + one small header read, nothing cached
 * across calls). A failed open/read must NOT reject: returning false falls
 * back to the pre-guard behavior (the file is accepted as before).
 */
function textHeadContainsNul(fp: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(fp, "r");
    const buf = Buffer.alloc(TEXT_NUL_SNIFF_BYTES);
    const n = readSync(fd, buf, 0, TEXT_NUL_SNIFF_BYTES, 0);
    // subarray(0, n): bytes past the read length are alloc-padding (zeros)
    // and must never count as a NUL hit.
    return buf.subarray(0, n).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

/**
 * THE shared acceptance predicate of the sync and async walkers (exported for
 * tests/test-build.mjs T8). Order of checks:
 *   allowed text ext → .dat keeps its own small data-file cap (unchanged);
 *     other text exts → TEXT_MAX_BYTES cap + 8 KB NUL sniff (Phase A guard);
 *   BINARY_DOC_EXTS (.docx) → BINARY_DOC_MAX_BYTES only — never sniffed;
 *   anything else → rejected (extension not allowed).
 */
export function acceptable(fp: string, size: number, allowed: ReadonlySet<string>): boolean {
  const ext = extname(fp).toLowerCase();
  if (allowed.has(ext)) {
    if (ext === ".dat") return size < DAT_MAX_BYTES;
    if (size > TEXT_MAX_BYTES) { warnSkippedBinary(fp, `size ${size} > limit ${TEXT_MAX_BYTES}`); return false; }
    if (textHeadContainsNul(fp)) { warnSkippedBinary(fp, "NUL byte in first 8 KB"); return false; }
    return true;
  }
  if (BINARY_DOC_EXTS.has(ext)) return size < BINARY_DOC_MAX_BYTES;
  return false;
}

export function chunkText(text: string, maxLines = 50): { content: string; lineStart: number; lineEnd: number }[] {
  const lines = text.split("\n");
  const chunks: { content: string; lineStart: number; lineEnd: number }[] = [];
  let i = 0;
  while (i < lines.length) {
    let end = Math.min(i + maxLines, lines.length);
    for (let j = end - 1; j > i + 10 && j > end - 15; j--) {
      if (lines[j]?.trim() === "") { end = j + 1; break; }
    }
    const chunk = lines.slice(i, end).join("\n");
    if (chunk.trim().length > 20) {
      chunks.push({ content: chunk, lineStart: i + 1, lineEnd: end });
    }
    i = end;
  }
  return chunks;
}

export function collectFiles(
  dirPath: string,
  exts?: Set<string>,
  excludePatterns: string[] = [],
): string[] {
  const allowed = exts ?? resolveExtensions(loadConfig());
  const ig = excludePatterns.length ? ignore().add(excludePatterns) : null;
  const files: string[] = [];
  const root = dirPath;

  function isExcluded(absPath: string): boolean {
    if (!ig) return false;
    const rel = relative(root, absPath);
    if (!rel || rel.startsWith("..")) return false;
    return ig.ignores(rel);
  }

  try {
    const stat = statSync(dirPath);
    if (stat.isFile()) {
      if (!acceptable(dirPath, stat.size, allowed)) return [];
      if (ig && ig.ignores(basename(dirPath))) return [];
      return [dirPath];
    }
  } catch { return []; }

  function walk(dir: string) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fp = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
          if (isExcluded(fp)) continue;
          walk(fp);
        } else {
          const ext = extname(entry.name).toLowerCase();
          if (!allowed.has(ext) && !BINARY_DOC_EXTS.has(ext)) continue;
          if (isExcluded(fp)) continue;
          try {
            if (acceptable(fp, statSync(fp).size, allowed)) files.push(fp);
          } catch {}
        }
      }
    } catch {}
  }
  walk(root);
  return files.map(normalizePath);
}

export function collectFromTracked(cfg: RagConfig): string[] {
  const out = new Set<string>();
  for (const p of cfg.trackedPaths) {
    if (!existsSync(p)) continue;
    for (const f of collectFiles(p, undefined, cfg.excludePatterns)) out.add(f);
  }
  return [...out];
}

/**
 * Async variant of collectFiles that uses fs.promises and yields to the event
 * loop between directories. Required for /rag rebuild on large trackedPaths
 * (45k+ files) — the synchronous walk pegs the event loop long enough that
 * the TUI freezes before reaching the embed phase. Adapted from
 * theli-ua/pi-local-rag@8432a15.
 */
export async function collectFilesAsync(
  dirPath: string,
  exts?: Set<string>,
  excludePatterns: string[] = [],
): Promise<string[]> {
  const allowed = exts ?? resolveExtensions(loadConfig());
  const ig = excludePatterns.length ? ignore().add(excludePatterns) : null;
  const files: string[] = [];
  const root = dirPath;

  function isExcluded(absPath: string): boolean {
    if (!ig) return false;
    const rel = relative(root, absPath);
    if (!rel || rel.startsWith("..")) return false;
    return ig.ignores(rel);
  }

  try {
    const st = await fsPromises.stat(dirPath);
    if (st.isFile()) {
      if (!acceptable(dirPath, st.size, allowed)) return [];
      if (ig && ig.ignores(basename(dirPath))) return [];
      return [dirPath];
    }
  } catch { return []; }

  async function walk(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      const fp = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
        if (isExcluded(fp)) continue;
        await walk(fp);
      } else {
        const ext = extname(entry.name).toLowerCase();
        if (!allowed.has(ext) && !BINARY_DOC_EXTS.has(ext)) continue;
        if (isExcluded(fp)) continue;
        try {
          const st = await fsPromises.stat(fp);
          if (acceptable(fp, st.size, allowed)) files.push(fp);
        } catch {}
      }
    }
    // Yield between directories so the event loop can process UI updates.
    await yield_();
  }

  await walk(root);
  return files.map(normalizePath);
}

export async function collectFromTrackedAsync(cfg: RagConfig): Promise<string[]> {
  const out = new Set<string>();
  for (const p of cfg.trackedPaths) {
    if (!existsSync(p)) continue;
    for (const f of await collectFilesAsync(p, undefined, cfg.excludePatterns)) out.add(f);
  }
  return [...out];
}

/** Returns true if `file` is matched by `excludePatterns` relative to any of `roots`. */
export function isExcludedByConfig(file: string, roots: string[], excludePatterns: string[]): boolean {
  if (!excludePatterns.length) return false;
  const ig = ignore().add(excludePatterns);
  for (const root of roots) {
    const rel = relative(root, file);
    if (!rel || rel.startsWith("..")) continue;
    if (ig.ignores(rel)) return true;
  }
  return false;
}

/**
 * Compute the same change-detection `hash` that `extractText` produces, but
 * WITHOUT the expensive extraction (no pdf-parse / mammoth / turndown). For
 * PDF/DOCX the hash is over the raw bytes (as a binary string); for HTML/text
 * it is over the UTF-8 string. This is all a no-change file needs to prove it
 * is unchanged, so an incremental `/rag rebuild` can skip re-reading/re-chunking
 * /re-embedding files that haven't moved. Reading + hashing all tracked files
 * takes ~seconds, versus minutes for full extraction.
 * `onProgress` (called every `step` files) lets the caller keep the TUI alive.
 */
export async function fileHashAsync(
  files: string[],
  onProgress?: (done: number, total: number) => void,
  step = 100,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < files.length; i++) {
    const fp = files[i];
    try {
      const ext = extname(fp).toLowerCase();
      const binary = ext === ".pdf" || ext === ".docx";
      const h = binary ? sha256(readFileSync(fp).toString("binary")) : sha256(readFileSync(fp, "utf-8"));
      out.set(normalizePath(fp), h);
    } catch { /* unreadable/missing — treated as "not indexed" by the caller */ }
    if (i % step === step - 1) { onProgress?.(i + 1, files.length); await yield_(); }
  }
  onProgress?.(files.length, files.length);
  return out;
}

// pdfjs (bundled inside pdf-parse) routes warnings through console.log with a
// "Warning: " prefix. On real-world PDFs this fires thousands of times per
// document ("Ran out of space in font private use area", missing glyphs, …).
// The font warnings come from pdf.worker.js, which is a separate webpack
// bundle whose verbosity is not externally configurable (its setVerbosityLevel
// export exists only as a placeholder at the outer module level). Filtering
// console.log for the known pdfjs prefixes is the only reliable approach.
const PDFJS_LOG_PREFIX = /^(Warning|Info|Deprecated API usage):/;
async function withPdfjsSilenced<T>(fn: () => Promise<T>): Promise<T> {
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === "string" && PDFJS_LOG_PREFIX.test(first)) return;
    if (ragTuiActive()) return; // pdfjs-era chatter must never paint raw into the live TUI
    origLog(...args);
  };
  try {
    return await fn();
  } finally {
    console.log = origLog;
  }
}

// ─── OCR fallback for image-based PDFs ───────────────────────────────────────

type OcrTooling = { available: false } | { available: true; langs: string };
let _ocrTooling: OcrTooling | undefined;
let _ocrUnavailableLogged = false;

/** One-shot probe for system pdftoppm + tesseract. Caches the result. */
export function getOcrTooling(): OcrTooling {
  if (_ocrTooling) return _ocrTooling;
  const pdftoppm = spawnSync("pdftoppm", ["-v"]);
  const tess = spawnSync("tesseract", ["--list-langs"], { encoding: "utf-8" });
  if (pdftoppm.error || tess.error) return (_ocrTooling = { available: false });
  // tesseract prints langs on stderr in some builds, stdout in others.
  const out = `${tess.stdout || ""}\n${tess.stderr || ""}`;
  const have = new Set(out.split(/\r?\n/).map(s => s.trim()).filter(Boolean));
  const wanted = ["jpn", "eng"].filter(l => have.has(l));
  if (!wanted.length) return (_ocrTooling = { available: false });
  return (_ocrTooling = { available: true, langs: wanted.join("+") });
}

/** Render `buf` to PNGs via pdftoppm, OCR each page via tesseract, return concatenated text. */
async function ocrPdf(buf: Buffer, langs: string, label: string): Promise<string> {
  const MAX_PAGES = 200;
  const PER_PAGE_TIMEOUT_MS = 60_000;
  const dir = mkdtempSync(join(tmpdir(), "rag-ocr-"));
  try {
    const pdfPath = join(dir, "in.pdf");
    writeFileSync(pdfPath, buf);
    const render = spawnSync("pdftoppm", ["-png", "-r", "200", pdfPath, join(dir, "p")], { encoding: "utf-8" });
    if (render.status !== 0) return "";
    const pages = readdirSync(dir).filter(f => f.startsWith("p-") && f.endsWith(".png")).sort();
    const total = Math.min(pages.length, MAX_PAGES);
    if (pages.length > MAX_PAGES) {
      ragQuiet(undefined, `[rag] OCR ${label}: ${pages.length} pages, capping at ${MAX_PAGES}`);
    }
    const out: string[] = [];
    for (let i = 0; i < total; i++) {
      stderrProgress(`[OCR ${i + 1}/${total}] ${label}`);
      await yield_();
      const r = spawnSync("tesseract", [join(dir, pages[i]), "-", "-l", langs], {
        encoding: "utf-8",
        timeout: PER_PAGE_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      });
      out.push(r.status === 0 ? (r.stdout ?? "") : "");
    }
    if (!ragTuiActive()) process.stderr.write(`\r\x1b[2K`);
    return out.join("\n\n");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

/** True if `text` looks too sparse for `numpages` to be the real content of the document. */
export function isSparsePdfText(text: string, numpages: number): boolean {
  return text.trim().length < 50 * Math.max(1, numpages);
}

/**
 * Read and decode a file into UTF-8 text. PDF and DOCX are routed through
 * extraction libraries; everything else is read as plain UTF-8. Hash is
 * computed over the raw bytes for binaries (so the source file's identity
 * drives skip-on-rebuild) and over the decoded text for plain text files.
 */
export async function extractText(fp: string): Promise<{ text: string; hash: string; size: number }> {
  const ext = extname(fp).toLowerCase();
  if (ext === ".pdf") {
    const buf = readFileSync(fp);
    const { default: pdf } = await import("pdf-parse/lib/pdf-parse.js");
    const data = await withPdfjsSilenced(() => pdf(buf));
    let text = data.text;
    if (isSparsePdfText(text, data.numpages ?? 1)) {
      const tools = getOcrTooling();
      if (tools.available) {
        const ocr = await ocrPdf(buf, tools.langs, basename(fp));
        if (ocr.trim().length > text.trim().length) text = ocr;
      } else if (!_ocrUnavailableLogged) {
        _ocrUnavailableLogged = true;
        ragEcho(undefined, `[rag] OCR unavailable: install pdftoppm + tesseract (with jpn/eng traineddata) to index image PDFs`, "warning");
      }
    }
    return { text, hash: sha256(buf.toString("binary")), size: buf.length };
  }
  if (ext === ".docx") {
    const buf = readFileSync(fp);
    const { default: mammoth } = await import("mammoth");
    const { value } = await mammoth.extractRawText({ buffer: buf });
    return { text: value, hash: sha256(buf.toString("binary")), size: buf.length };
  }
  if (ext === ".html" || ext === ".htm") {
    const { default: TurndownService } = await import("turndown");
    const raw = readFileSync(fp, "utf-8");
    const td = new TurndownService({
      headingStyle: "atx",
      codeBlockStyle: "fenced",
      blankReplacement: (_content, node) => node.tagName === "BR" ? "\n" : "",
    });
    td.remove(["script", "style"]);
    td.remove(["nav", "footer"]);
    const text = td.turndown(raw);
    return { text, hash: sha256(raw), size: raw.length };
  }
  const text = readFileSync(fp, "utf-8");
  return { text, hash: sha256(text), size: text.length };
}
