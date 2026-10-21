/**
 * convert_jsonl_conv — convert a pi session .jsonl into readable .txt files
 * and open the result folder. STANDALONE TypeScript command — no Python, no
 * external script, no child process. For pi THIS file is the source of truth.
 *
 * CONTRACT (ground truth = the .jsonl file itself):
 *   ONE OUTPUT FILE PER NON-EMPTY JSONL LINE — with NO filtering of record
 *   types. Session header, model_change, thinking_level_change, message,
 *   custom_message (hook-injected <rag-context> payloads) and custom session
 *   entries (rag-subagent-frame, om.observations, om.reflections, …) are all
 *   exported, in line order. Only empty lines and lines that are not valid
 *   JSON objects (reported as WARN) produce no file.
 *
 * FILENAME PATTERN:  {index}_line{jsonl line}_{type}[_{qualifier}][_{id}].{ext}
 *   index     001-based sequential output number (this is the sort key)
 *   line      1-based physical line in the .jsonl  (exact provenance)
 *   type      record.type                  e.g. message, custom, session
 *   qualifier message   -> role             e.g. system, assistant, toolResult
 *             custom*   -> customType       e.g. rag-subagent-frame, rag
 *             otherwise -> omitted
 *   id        record.id when present
 *   Examples:
 *     001_line1_session_01a15995-….txt
 *     004_line4_custom_rag-subagent-frame_ddbfef76.txt
 *     005_line5_message_system_2d510032.txt
 *     007_line7_custom_message_rag_1f785a5b.txt
 *
 * CONFORMANCE: golden_test.cjs validates the contract against every real
 * session .jsonl in both modes (one file per line, filename pattern, source
 * record round-trip byte-equality in --json mode). The legacy
 * ~/.pi/jsonl_to_messages.py script is NOT the reference anymore — it still
 * drops session-metadata lines (CONTENT_TYPES filter).
 *
 * Usage:
 *   /convert_jsonl_conv <session.jsonl | unique fragment>          readable mode (default)
 *   /convert_jsonl_conv <session.jsonl | unique fragment> [--json] JSON mode (per-line
 *                                                                  .txt/.json + _index.txt,
 *                                                                  Notepad++ JSON Viewer)
 *
 * The file is AUTOMATICALLY SEARCHED for:
 *   1. treated as a direct path if it exists (absolute or vs cwd),
 *   2. otherwise matched as a case-insensitive fragment against every
 *      *.jsonl under ~/.pi/agent/sessions/ (exact filename wins over
 *      fragment matches; ambiguous fragment -> 5 newest candidates listed).
 * On success the containing folder is opened with Explorer.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";

const SESSIONS_ROOT = path.join(homedir(), ".pi", "agent", "sessions");
const STATUS_KEY = "convert_jsonl";
const USAGE = "Usage: /convert_jsonl_conv <session.jsonl | unique fragment> [--json]";

const MAX_WALK_DEPTH = 8; // sessions/<sanitized-cwd>/<file>.jsonl = depth 2; guard only

// ---------------------------------------------------------------------------
// File search (auto-locate the session file)
// ---------------------------------------------------------------------------

/** Every *.jsonl under root (bounded recursion, never follows into loops). */
export function findSessionFiles(root: string = SESSIONS_ROOT): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_WALK_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable dir -> skip, do not abort the search
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".jsonl")) out.push(full);
    }
  };
  walk(root, 0);
  return out;
}

/** Resolve the user argument to exactly one .jsonl file, or an error message. */
export function resolveSession(
  raw: string
): { ok: true; file: string } | { ok: false; error: string } {
  const arg = pyStrip(raw).replace(/^["']+|["']+$/g, "").replace(/^@+/, "");
  if (!arg) return { ok: false, error: USAGE };

  // 1. Direct path (absolute, or relative to cwd) — wins over fragment search.
  const asPath = path.resolve(arg);
  try {
    if (existsSync(asPath) && statSync(asPath).isFile()) return { ok: true, file: asPath };
  } catch {
    /* fall through to search */
  }

  // 2. Case-insensitive fragment match on the file NAME.
  const needle = arg.toLowerCase();
  const hits = findSessionFiles().filter((f) => path.basename(f).toLowerCase().includes(needle));
  if (hits.length === 0)
    return { ok: false, error: `No *.jsonl matching "${arg}" under ${SESSIONS_ROOT}` };

  // Exact filename (with or without .jsonl) beats fragment matches.
  const exact = hits.filter((f) => {
    const b = path.basename(f).toLowerCase();
    return b === needle || b === `${needle}.jsonl`;
  });
  const pool = exact.length > 0 ? exact : hits;

  if (pool.length > 1) {
    const byMtime = pool
      .map((f) => {
        let m = 0;
        try {
          m = statSync(f).mtimeMs;
        } catch {
          /* keep 0 -> sorts last */
        }
        return { f, m };
      })
      .sort((a, b) => b.m - a.m)
      .map((x) => x.f);
    const shown = byMtime.slice(0, 5).map((f) => "  " + path.basename(f)).join("\n");
    const more = byMtime.length > 5 ? `\n  … and ${byMtime.length - 5} more` : "";
    return {
      ok: false,
      error: `${pool.length} sessions match "${arg}" — be more specific:\n${shown}${more}`,
    };
  }
  return { ok: true, file: pool[0] };
}

// ---------------------------------------------------------------------------
// Converter — ground truth = the .jsonl, one file per line, no type filter
// ---------------------------------------------------------------------------

export type ConvertMode = "readable" | "json";

export interface ConvertOptions {
  /** Checked before every record write; true -> stop, outcome.aborted = true. */
  isAborted?: () => boolean;
  /** Called after each record with (done, total). */
  onProgress?: (done: number, total: number) => void;
}

export interface ConvertOutcome {
  count: number; // records written (== one file per exported line, unless aborted)
  outDir: string;
  summary: string; // exact summary line surfaced in the notify
  warnings: string[]; // per-line "invalid JSON skipped" notices
  aborted: boolean;
}

export interface FoundRecord {
  lineNo: number; // 1-based physical line number in the source file
  record: Record<string, unknown>;
}

/** Result shape kept camelCase but renamed: this exports RECORDS, not messages. */
export interface ExtractResult {
  records: FoundRecord[];
  warnings: string[];
}

/**
 * Python `str.strip()` whitespace set — deliberately EXCLUDES U+FEFF (python
 * does not treat BOM as whitespace, JavaScript's trim() does) and INCLUDES
 * \x1c-\x1e + \x85 (which JS trim() does not).
 */
const PY_WS = " \\t\\n\\r\\f\\v\\x1c-\\x1e\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP_RE = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "g");
const PY_RSTRIP_RE = new RegExp(`[${PY_WS}]+$`, "g");

function pyStrip(s: string): string {
  return s.replace(PY_STRIP_RE, "");
}
function pyRstrip(s: string): string {
  return s.replace(PY_RSTRIP_RE, "");
}

/** Python str() for the value shapes that occur in session records. */
function pyStr(v: unknown): string {
  if (v === null || v === undefined) return "None"; // python f"{None}"
  if (typeof v === "boolean") return v ? "True" : "False"; // python f"{True}"
  if (typeof v === "number") return pyNum(v);
  if (typeof v === "string") return v;
  return String(v); // dict/list in an id field — unreachable in practice
}

/**
 * Python str() of a number. CENSUS (2026-10-17, all real session files,
 * 297041 literals): every number is a plain non-negative integer < 2^53, so
 * String(v) is byte-identical to Python. Float/exponent fall-through kept as
 * insurance; it does NOT reproduce Python's sci-notation style thresholds.
 */
function pyNum(v: number): string {
  return String(v);
}

/**
 * reformatEmbedded() — mirror of python `json.dumps(json.loads(s),
 * ensure_ascii=False, indent=2)` with ONE extra guarantee: NUMBER tokens are
 * copied verbatim from the source. JS JSON.parse would coerce `100.0` -> 100
 * (python keeps `100.0`), and would corrupt integers > 2^53 — both forbidden.
 * Strings/keys are canonicalized via parse+stringify exactly like python
 * (escapes unescaped, unicode raw). Duplicate keys: python dict semantics
 * (first position, last value). Returns null on failure -> caller keeps the
 * ORIGINAL string, matching python's `except Exception: pass`.
 */
const EMBED_FAIL = Symbol("embed-json-fail");

export function reformatEmbedded(raw: string): string | null {
  let i = 0;
  const n = raw.length;
  const pad = (depth: number) => "  ".repeat(depth);
  const ws = () => {
    // python json allows only space, tab, LF, CR between tokens
    while (i < n && (raw[i] === " " || raw[i] === "\t" || raw[i] === "\n" || raw[i] === "\r")) i++;
  };
  const NUM_RE = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|NaN|Infinity|-Infinity)/;

  /** Consume a JSON string token, return its PARSED content (python unescape). */
  const parseString = (): string => {
    if (raw[i] !== '"') throw EMBED_FAIL;
    const start = i++;
    while (i < n) {
      const c = raw[i];
      if (c === "\\") {
        const e = raw[i + 1];
        if (e === undefined || !'"\\/bfnrtu'.includes(e)) throw EMBED_FAIL;
        if (e === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) throw EMBED_FAIL;
          i += 6;
        } else i += 2;
        continue;
      }
      if (c === '"') {
        i++;
        return JSON.parse(raw.slice(start, i));
      }
      if (c.charCodeAt(0) < 0x20) throw EMBED_FAIL; // python strict=True rejects
      i++;
    }
    throw EMBED_FAIL;
  };

  /** Render value at nesting depth `depth`, mirroring dumps(indent=2) layout. */
  const render = (depth: number): string => {
    ws();
    const c = raw[i];
    if (c === "{") {
      i++;
      ws();
      if (raw[i] === "}") {
        i++;
        return "{}";
      }
      const order: string[] = [];
      const vals = new Map<string, string>();
      for (;;) {
        ws();
        const key = parseString();
        ws();
        if (raw[i] !== ":") throw EMBED_FAIL;
        i++;
        const v = render(depth + 1);
        if (!vals.has(key)) order.push(key); // python dict: first position…
        vals.set(key, v); // …last value wins
        ws();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        if (raw[i] === "}") {
          i++;
          break;
        }
        throw EMBED_FAIL;
      }
      const body = order
        .map((k) => "\n" + pad(depth + 1) + JSON.stringify(k) + ": " + vals.get(k))
        .join(","); // dumps separates entries with ','
      return "{" + body + "\n" + pad(depth) + "}";
    }
    if (c === "[") {
      i++;
      ws();
      if (raw[i] === "]") {
        i++;
        return "[]";
      }
      const items: string[] = [];
      for (;;) {
        items.push(render(depth + 1));
        ws();
        if (raw[i] === ",") {
          i++;
          continue;
        }
        if (raw[i] === "]") {
          i++;
          break;
        }
        throw EMBED_FAIL;
      }
      const body = items.map((v) => "\n" + pad(depth + 1) + v).join(","); // dumps separates with ','
      return "[" + body + "\n" + pad(depth) + "]";
    }
    if (c === '"') return JSON.stringify(parseString());
    if (c === "t") return kw("true");
    if (c === "f") return kw("false");
    if (c === "n") return kw("null");
    const m = NUM_RE.exec(raw.slice(i));
    if (m) {
      i += m[0].length;
      return m[0]; // verbatim — number text preserved (100.0 stays 100.0)
    }
    throw EMBED_FAIL;
  };
  const kw = (word: string): string => {
    if (raw.startsWith(word, i)) {
      i += word.length;
      return word;
    }
    throw EMBED_FAIL;
  };

  try {
    ws();
    if (i >= n) throw EMBED_FAIL;
    const out = render(0);
    ws();
    if (i !== n) throw EMBED_FAIL; // trailing data -> python json.loads fails too
    return out;
  } catch (e) {
    if (e === EMBED_FAIL) return null;
    throw e;
  }
}

/**
 * fmt_value() — 1:1 rendering semantics incl. the original's exact indentation
 * quirk (value rendered at level+1 AFTER "key: ", producing the double indent).
 */
export function fmtValue(value: unknown, level = 0): string {
  const pad = "  ".repeat(level);
  if (typeof value === "boolean") return pad + (value ? "true" : "false");
  if (value === null || value === undefined) return pad + "null";
  if (typeof value === "number") return pad + pyNum(value);
  if (typeof value === "string") {
    const s = value;
    const t = pyStrip(s); // embedded JSON -> pretty-print, still complete
    if (t.startsWith("{") || t.startsWith("[")) {
      const pretty = reformatEmbedded(s); // null -> keep original, like python's except: pass
      if (pretty !== null) return pad + pretty;
    }
    return pad + s;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return pad + "[]";
    const lines = [pad + "["];
    for (const item of value) lines.push(fmtValue(item, level + 1));
    lines.push(pad + "]");
    return lines.join("\n");
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return pad + "{}";
    const lines = [pad + "{"];
    for (const [key, item] of entries) {
      lines.push(
        key === "" ? fmtValue(item, level + 1) : pad + "  " + key + ": " + fmtValue(item, level + 1)
      );
    }
    lines.push(pad + "}");
    return lines.join("\n");
  }
  return pad + String(value);
}

/**
 * extractRecords() — THE core contract: every non-empty line of the .jsonl is
 * parsed and kept, whatever record.type it carries. NO type filtering. Only
 * empty lines and lines that fail JSON parsing (or are not JSON objects) are
 * skipped — those warnings are reported back to the caller.
 */
export function extractRecords(src: string): ExtractResult {
  const warnings: string[] = [];
  const records: FoundRecord[] = [];
  // Python-style universal newlines: translate \r\n and lone \r to \n first,
  // then iterate; a BOM (if any) survives in the line (JSON.parse tolerates it
  // at position 0 in modern V8; strip defensively if not).
  const lines = readFileSync(src, "utf8").replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((raw, idx) => {
    const line = pyStrip(raw);
    if (line.length === 0) return; // blank line -> no file (not a record)
    const lineNo = idx + 1;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch (err) {
      warnings.push(
        `  WARN line ${lineNo}: invalid JSON skipped (${err instanceof Error ? err.message : err})`
      );
      return;
    }
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      warnings.push(`  WARN line ${lineNo}: not a JSON object — skipped`);
      return;
    }
    records.push({ lineNo, record: record as Record<string, unknown> });
  });
  return { records, warnings };
}

/** python: role = msg.get("role","?") if isinstance(msg, dict) else "?" */
function roleOf(msg: unknown): string {
  if (msg !== null && typeof msg === "object" && !Array.isArray(msg)) {
    const m = msg as Record<string, unknown>;
    return pyStr("role" in m ? m.role : "?");
  }
  return "?";
}

/** The record's type + its qualifier (role for messages, customType for
 *  custom/custom_message, nothing else) — the two filename/label ingredients. */
function typeAndQualifier(record: Record<string, unknown>): { type: string; qual: string } {
  const type = typeof record.type === "string" && record.type ? record.type : "unknown";
  if (type === "message") return { type, qual: roleOf(record.message) };
  const ct = record.customType;
  return { type, qual: typeof ct === "string" && ct ? ct : "" };
}

/** Human label used in file heads and _index.txt: "message:system",
 *  "custom:rag-subagent-frame", "custom_message:rag", "session", … */
export function recordLabel(record: Record<string, unknown>): string {
  const { type, qual } = typeAndQualifier(record);
  return qual ? `${type}:${qual}` : type;
}

/** Path-safe filename fragment — unicode alnum or "-_."  kept, else "-". */
export function fnameRole(role: string): string {
  return [...role].map((c) => (/[\p{L}\p{N}_\-.]/u.test(c) ? c : "-")).join("");
}

/**
 * outputStem() — the filename WITHOUT extension, per the documented pattern:
 *   {index padded}_line{jsonl line}_{type}[_{qualifier}][_{id}]
 */
export function outputStem(
  idx: number,
  lineNo: number,
  record: Record<string, unknown>,
  width = 3
): string {
  const { type, qual } = typeAndQualifier(record);
  const parts = [zeroPad(idx, width), `line${lineNo}`, fnameRole(type)];
  if (qual) parts.push(fnameRole(qual));
  const rawId = record.id;
  const id =
    typeof rawId === "string" && rawId
      ? rawId
      : typeof rawId === "number"
        ? String(rawId)
        : "";
  if (id) parts.push(fnameRole(id));
  return parts.join("_");
}

/**
 * record_readable() — head + dashes + full fmt dump, rstrip semantics,
 * including the display:false annotation (content WAS sent to the model).
 * Head: "[line {N}] [{label}] {timestamp}".
 */
export function recordReadable(record: Record<string, unknown>, lineNo: number): string {
  const label = recordLabel(record);
  const when = pyStr("timestamp" in record ? record.timestamp : "");
  const hidden =
    record.type === "custom_message" && record.display === false
      ? " · hidden on screen (display:false — content WAS sent to the model)"
      : "";
  const head = pyRstrip(`[line ${lineNo}] [${label}]${hidden} ${when}`);
  const dashes = "-".repeat([...head].length); // code points, like python len()
  const body = fmtValue(record, 0);
  return pyRstrip(`${head}\n${dashes}\n${body}`) + "\n";
}

/** Python text-mode write: \n -> os.linesep on Windows, nothing else. */
function writeText(file: string, content: string): void {
  writeFileSync(file, process.platform === "win32" ? content.replace(/\n/g, "\r\n") : content, "utf8");
}

function zeroPad(i: number, width: number): string {
  return String(i).padStart(width, "0");
}

/**
 * convertSession() — one output file per exported line.
 * outDir defaults to the source path minus its extension (python `with_suffix("")`).
 */
export function convertSession(
  src: string,
  mode: ConvertMode,
  outDirArg?: string,
  opts: ConvertOptions = {}
): ConvertOutcome {
  const { records, warnings } = extractRecords(src);
  const name = path.basename(src);
  const outDir =
    outDirArg ?? path.join(path.dirname(src), path.basename(src, path.extname(src)));

  if (records.length === 0) {
    return {
      count: 0,
      outDir,
      summary: `  no records found in ${name}`,
      warnings,
      aborted: false,
    };
  }
  mkdirSync(outDir, { recursive: true });
  const total = records.length;
  const width = Math.max(String(total).length, 3); // zero-pad 001

  const aborted = () => opts.isAborted?.() === true;
  let done = 0;

  if (mode === "json") {
    const index: string[] = [];
    for (const { lineNo, record } of records) {
      if (aborted()) break;
      done++;
      const stem = outputStem(done, lineNo, record, width);
      // json.dump(record, ensure_ascii=False, indent=2) — no trailing newline
      writeText(path.join(outDir, `${stem}.json`), JSON.stringify(record, null, 2));
      index.push(
        `${zeroPad(done, width)}\t${pyStr(record.id ?? "-")}\t${recordLabel(record)}\t(line ${lineNo})`
      );
      opts.onProgress?.(done, total);
    }
    if (!aborted()) writeText(path.join(outDir, "_index.txt"), index.join("\n") + "\n");
  } else {
    const combined = [`# Conversation: ${name}\n`];
    for (const { lineNo, record } of records) {
      if (aborted()) break;
      done++;
      const stem = outputStem(done, lineNo, record, width);
      const text = recordReadable(record, lineNo);
      writeText(path.join(outDir, `${stem}.txt`), text);
      combined.push(text);
      opts.onProgress?.(done, total);
    }
    if (!aborted()) writeText(path.join(outDir, "_conversation.txt"), combined.join("\n"));
  }

  const wasAborted = done < total;
  const summary = wasAborted
    ? `  ${name}: ${done}/${total} records (ABORTED) -> ${outDir}`
    : mode === "json"
      ? `  ${name}: ${total} records -> ${outDir}`
      : `  ${name}: ${total} records (decoded \\n) -> ${outDir}`;
  return { count: done, outDir, summary, warnings, aborted: wasAborted };
}

// ---------------------------------------------------------------------------
// Command wiring
// ---------------------------------------------------------------------------

/** Open a folder in Explorer. The path is always included in the final notify. */
function openFolder(dir: string): void {
  try {
    const ex = spawn("explorer.exe", [dir], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    ex.on("error", () => {
      /* path already notified */
    });
    ex.unref();
  } catch {
    /* ignore */
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("convert_jsonl_conv", {
    description:
      "Convert a pi session .jsonl into readable .txt files — ONE FILE PER LINE, every record type kept (no filtering), standalone TS, no Python (auto-finds the file) — /convert_jsonl_conv <name.jsonl | unique fragment> [--json]",
    async handler(args, ctx) {
      // Flags: default readable mode; --json switches to per-line .json output.
      const jsonMode = /(^|\s)--json(\s|$)/.test(args ?? "");
      const query = (args ?? "")
        .replace(/(^|\s)--json(?=\s|$)/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      const resolved = resolveSession(query);
      if (!resolved.ok) {
        ctx.ui.notify(resolved.error, "warning");
        return;
      }
      const src = resolved.file;

      const outcome = convertSession(src, jsonMode ? "json" : "readable", undefined, {
        isAborted: () => ctx.signal?.aborted === true,
        onProgress: (done, total) => ctx.ui.setStatus(STATUS_KEY, `${done}/${total} records`),
      });
      ctx.ui.setStatus(STATUS_KEY, undefined);

      if (outcome.aborted) {
        ctx.ui.notify(`convert_jsonl_conv aborted — ${outcome.summary}`, "warning");
        return; // no folder opened on abort (matches previous kill semantics)
      }
      if (outcome.count === 0) {
        ctx.ui.notify(`convert_jsonl_conv — ${outcome.summary}`, "warning");
        return;
      }

      openFolder(outcome.outDir);
      const warn = outcome.warnings.length > 0 ? ` (${outcome.warnings.length} line(s) skipped)` : "";
      ctx.ui.notify(`convert_jsonl_conv — ${outcome.summary}${warn} → folder opened`, "info");
    },
  });
}