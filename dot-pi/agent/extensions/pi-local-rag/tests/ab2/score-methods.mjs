#!/usr/bin/env node
/**
 * score-methods.mjs — METHOD-scoring benchmark harness for the /rag-subagent
 * profiles over tests/ab2/questions.json (the 10 in-topic questions).
 *
 * NEW FILES ONLY: this harness writes NOTHING outside tests/ab2/method-scores/
 * (results.jsonl, judge.jsonl, payloads/, REPORT.md) and never touches
 * production .ts/.md, existing tests or config (config is read via
 * loadConfig() — read-only).
 *
 * DEVIATION FROM PRODUCTION (v2, deliberate — the ONLY one): the run cell
 * spawns the child DIRECTLY through spawnRagSubagent with every production
 * spawn option mirrored option-for-option from runSubprocessOkfOnly
 * (subprocessOkf.ts L792+) / runSubprocessGrep (subprocessGrep.ts L755+):
 * planOkfRun → void edge recorded WITHOUT spawning ({ok:false, void:true,
 * note}), the okf freshness header + per-variant system prompts through the
 * SAME builders (incl. the okf-wiki shortlistWikiConcepts pre-pass),
 * buildOkfTask/buildGrepTask bodies, capOkfPayload budget (okf family), the
 * EXACT production stall formula, and resolveGrepModel(ragModel)+
 * ragThinkingLevel resolution — but the harness records the FULL
 * RagSubagentRun (model/stopReason/errorMessage/exitCode/stderr) instead of
 * the SmokeRunResult narrowing of the production wrapper. v1 called the
 * production entries and read only SmokeRunResult — that blind spot is why
 * the first full sweep shipped 37/49 "empty answer" / silent-timeout
 * records with zero diagnosable state (SmokeRunResult narrowing documented
 * again in REPORT.md's methodology note).
 *
 * Four CLI modes (one CLI mode per invocation, children ALWAYS sequential —
 * never parallel):
 *
 *   node tests/ab2/score-methods.mjs --method <name|all> [--limit N] [--rerun]
 *       RUN phase — one child per (method, question) pair through the
 *       PRODUCTION entry points: okf-family methods → runSubprocessOkfOnly
 *       (variant: <method name>, exactly how index.ts dispatches), the grep
 *       methods → runSubprocessGrep (no model/ragModel/thinkingLevel override →
 *       production-default resolution); timeout 300 000 ms — with TWO
 *       G-family cells threading the production variant through to
 *       buildGrepSystemPrompt(trackedPaths, variant) exactly like index.ts's
 *       `variant: dispatch.profile`:
 *         · REFERENCE profile `all-grep-full`: global cap removal (2026-10-18) +
 *           completeness-first annex, 600 000 ms budget (stall = the
 *           production formula at that timeout: min(120_000, max(45_000,
 *           floor(600_000/4))) = 120_000 ms; production: the hook's 900 s
 *           timeout), variant recorded in the row.
 *         · 8th profile `grep-vector`: tools = grepToolsForVariant("grep-vector")
 *           → VECTOR_TOOLS (read,grep,find,ls,bash + rag_query,rag_expand —
 *           passed through agent.tools VERBATIM, NEVER stripped; the child
 *           registers the rag_* tools via env PI_RAG_SUBAGENT=1), system
 *           prompt = buildGrepSystemPrompt(trackedPaths, "grep-vector") with the
 *           VECTOR MODE annex, standard 300 000 ms budget (stall = the
 *           production formula at that timeout = 75 000 ms), variant AND
 *           tools recorded in the row.
 *       Every other variant value stays byte-identical classic G dispatch.
 *       Appends ONE JSON
 *       line per pair to method-scores/results.jsonl (append-only resume:
 *       pairs already recorded ok:true are skipped — UNLESS `--rerun` is
 *       passed with `--method <name|all>`, which skips that resume gate and
 *       forces EVERY selected cell to re-run as a fresh attempt; append-only
 *       is respected and report/judge already follow the latest attempt, so
 *       the new line simply wins) and saves every payload
 *       to method-scores/payloads/<method>--<qid>.txt (overwrite on re-run).
 *
 *   node tests/ab2/score-methods.mjs --judge [--limit N] [--force] [--only <qid,qid>]
 *       COMPLETENESS phase — for every question that has one payload for
 *       EVERY benchmark method: ONE blind FILE-READING judge child
 *       (spawnRagSubagent, agent.tools: ['read'] → --tools read,
 *       timeout 600 000 ms). The SPLIT judge task: a SMALL descriptor JSON
 *       (< 10 KB: keyFacts + scoring rules + nKeyFacts + a per-label payload
 *       POINTER list) at method-scores/judge-tasks/<qid>.json PLUS ONE plain
 *       text payload file per label at
 *       method-scores/judge-tasks/<qid>/<label>.txt (raw payload text as-is —
 *       UNCAPPED since the fair-comparison pass, so a payload MAY exceed the
 *       < 45 KB the capped era assumed: the descriptor lists each payload's
 *       byte size and the task body pages oversized files with offset/limit).
 *       The child's task body is only a
 *       SHORT (< 2000 char) pointer at that ABSOLUTE descriptor path (read it,
 *       then read EVERY payload file it lists — one read each), so payloads
 *       NEVER enter the spawn argv (inlining them blew the Windows 32 767-char
 *       command line — `spawn ENAMETOOLONG` on the biggest questions; one big
 *       JSON used to blow the child read tool's 50 KB single-file cap →
 *       "judge timed out after 180000 ms" on 4 qids).
 *       On success the whole <qid> payload folder (and its descriptor) is
 *       DELETED; on final failure BOTH are KEPT as the forensics artifact
 *       beside its judged:false line. One payload per
 *       method is mapped to labels A-H by a qid-seeded deterministic shuffle
 *       (blind + randomized). Strict
 *       parse of `^([A-H])\\s+([0-9.]+)/(\\d+)` lines — validation scoped to
 *       the question's EXPECTED label set (the methods with a payload); every
 *       denominator must equal the question's keyFact count. Retry ONCE on any
 *       failure; a still
 *       broken judge records {qid, judged:false, reason} — scores are NEVER
 *       guessed. Appends to method-scores/judge.jsonl (resumable — a qid whose
 *       latest line is judged:false is RE-ATTEMPTED on the next --judge run).
 *       The report/judge scoring always follows the LATEST judged:true entry
 *       per qid (append-only latest-wins). `--judge --force` re-judges EVERY
 *       COMPLETE question from scratch — INCLUDING qids that already carry a
 *       judged:true line — appending fresh judged:true lines (append-only).
 *
 *   node tests/ab2/score-methods.mjs --report
 *       SYNTHESIS — per-method completeness / tokens / time + ranks +
 *       composite, per-question matrix, hypothesis verdict →
 *       method-scores/REPORT.md + main table on stdout (rows = the CONFIG
 *       method set — a method present only in results.jsonl is EXCLUDED).
 *
 *   node tests/ab2/score-methods.mjs --diagnose [<method> <qid>]
 *       DIAGNOSE phase — ONE fresh attempt per FAILING cell (last attempt
 *       neither ok nor void), or exactly the cell given as
 *       --diagnose <method> <qid> (re-run even if its last attempt is ok —
 *       either outcome is data). Appends to the SAME results.jsonl (append-
 *       only: scoring state follows normal attempt semantics) and prints a
 *       boxed diagnostic per cell: model, stopReason, tokens, wall, errMsg,
 *       stderrTail, 120-char payload preview, attempt count. One child at a
 *       time; never crashes — a broken cell prints its box and moves on.
 *
 *   node tests/ab2/score-methods.mjs --fixture   (hidden, offline)
 *       Validates the judge-parse logic and the report builder on a synthetic
 *       N-method × 2-question fixture (N = RAG_PROFILES.length) inside a temp
 *       dir (NO spawn, NO writes to the real results), prints PASS, self-cleans.
 *
 * Metric definitions (also rendered into REPORT.md):
 *   completeness = blind judged fraction (mean over judged questions of the
 *                  mean per-keyFact 0|0.5|1 score / keyFact count).
 *   tokens       = mean(tokensIn + tokensOut) over recorded runs (last
 *                  attempt per pair wins; failed/void runs included — those
 *                  tokens were still spent); split in/out also shown.
 *   time         = mean runner wallMs (median also shown).
 *   ranks        = 1 = best (completeness desc, tokens asc, time asc); exact
 *                  ties share the average rank. Composite = mean of the 3
 *                  ranks (equal weight), tie-broken by higher completeness.
 */
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// ── pin the global pi CLI (runner convention — run-okf-inline-live.mjs L24-29) ─
const PI_CLI = join(homedir(), "AppData", "Roaming", "npm", "node_modules",
  "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
if (!process.env.PI_CLI_PATH && existsSync(PI_CLI)) process.env.PI_CLI_PATH = PI_CLI;

// ── output locations (all NEW files under tests/ab2/method-scores/) ──────────
const HERE = fileURLToPath(new URL("./", import.meta.url));
const SUITE_PATH = join(HERE, "questions.json");
const RESULTS_DIR = join(HERE, "method-scores");
const RESULTS_PATH = join(RESULTS_DIR, "results.jsonl");
const JUDGE_PATH = join(RESULTS_DIR, "judge.jsonl");
const PAYLOAD_DIR = join(RESULTS_DIR, "payloads");
// One judge task JSON per question (file-reading judge) — deleted on success,
// KEPT on final failure (forensics for its judged:false line).
const JUDGE_TASKS_DIR = join(RESULTS_DIR, "judge-tasks");
const REPORT_PATH = join(RESULTS_DIR, "REPORT.md");

const RUN_TIMEOUT_MS = 300_000; // spec hard cap for both run entries —
// every run cell EXCEPT the all-grep-full reference row
const FULL_RUN_TIMEOUT_MS = 600_000; // all-grep-full budget only (production: the hook's 900 s)
const FULL_VARIANT = "all-grep-full"; // the ONLY variant that changes the G budget
const VECTOR_VARIANT = "grep-vector";  // 8th profile: G dispatch variant → VECTOR_TOOLS + VECTOR MODE annex (300 000 ms budget kept)
const JUDGE_TIMEOUT_MS = 600_000;
// The judge is a file-reading round now (descriptor + up to 8 payload reads +
// scoring) — the local model exceeded 180 000 ms on the big questions (4 qids
// died as "judge timed out after 180000 ms"), so the child gets 600 000 ms.
// A loaded gateway may still take >45 s to emit its first JSON event — the
// 90 s stall guard covers it, well under the 600 s cap.
const JUDGE_STALL_MS = 90_000;

// G-family stall (subprocessGrep.ts production formula at the CELL's budget):
// all-grep-full: min(120_000, max(45_000, floor(600_000/4))) = 120_000;
// grep-vector / classic G: min(120_000, max(45_000, floor(300_000/4))) = 75_000.
const stallFor = (timeoutMs) => Math.min(120_000, Math.max(45_000, Math.floor(timeoutMs / 4)));

// ── v2 run-phase semantics (resume + pacing) ─────────────────────────────────
// A (method,qid) is DONE when its LAST attempt is ok:true; cells whose last
// attempt is void:true are done-as-void; EVERYTHING else is retried on the
// next run-phase invocation. Within one invocation each failing cell gets at
// most ONE automatic retry (max 2 attempts / invocation).
const COOL_DOWN_MS = 3_000;   // after EVERY child spawn
const RETRY_COOL_MS = 15_000; // pause before the single per-cell auto-retry
// Fail-reason buckets (report histogram): timeout | empty | stall |
// harness-error (| other = overflow bucket, non-fatal).
const FAIL_BUCKETS = ["timeout", "empty", "stall", "harness-error", "other"];
// The VOID note runVisibleSubagent itself produces (shares VOID_MARK) — the
// direct-spawn path reuses the exact production string.
const VOID_NOTE = "unrelated to the corpus — nothing to inject (payload edge)";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Full A–H label range (8 METHODS since the grep-vector append) — but EVERY
// validation is scoped to the EXPECTED set (one label per method with a
// payload for the qid → labelsForCount(n)).
const LABELS = ["A", "B", "C", "D", "E", "F", "G", "H"];
/** Labels for one question: one per method present — A, B, C, … (bounded by LABELS). */
const labelsForCount = (n) => LABELS.slice(0, n);
// The ONLY void markers the production notes use (verified):
//   okf plan edges (no-bundles / unrelated)  → note contains "nothing to inject"
//   okf payload edge + G UNRELATED payload      → "…nothing to inject (payload edge)"
const VOID_MARK = "nothing to inject";
// G/Okf runVisibleSubagent failure note for a hard timeout (subprocessSmoke.ts).
const TIMEOUT_NOTE = /^timeout after \d+ ms$/;
const JUDGE_LINE = /^([A-H])\s+([0-9.]+)\/(\d+)$/;

const { loadConfig, RAG_PROFILES, OKF_VARIANT_PROFILES } = await import("../../config.ts");
const METHOD_DEFS = RAG_PROFILES; // [{name,label}] — every benchmark method (N = RAG_PROFILES.length)
const METHOD_NAMES = METHOD_DEFS.map(p => p.name);
const METHOD_LABEL = new Map(METHOD_DEFS.map(p => [p.name, p.label]));

const USAGE = [
  "usage:",
  "  node tests/ab2/score-methods.mjs --method <name|all> [--limit N] [--rerun]   # run phase (v2 direct spawn, sequential children); --rerun = force re-run of cells already ok/void (append-only; report/judge follow the latest attempt)",
  "  node tests/ab2/score-methods.mjs --judge [--limit N] [--force] [--only qid,…]  # completeness phase (1 judge child/question); --force re-judges every complete qid; --only = comma qid filter",
  "  node tests/ab2/score-methods.mjs --report                          # ranking synthesis → method-scores/REPORT.md",
  "  node tests/ab2/score-methods.mjs --diagnose [<method> <qid>]       # box diagnostics: failing cell(s), or the given cell",
].join("\n");

// ─── v2 attempt bookkeeping + failure buckets (pure — exercised by --fixture) ─

/** key → attempt count (one results.jsonl line = one attempt; v1 lines count;
 *  a stamped `attempt:` field from a v2 line also counts — max of both, so a
 *  dropped/unparsed earlier line can never renumber attempts backwards). */
function attemptCounts(rows) {
  const m = new Map();
  for (const r of rows) {
    if (!r || !r.method || !r.qid) continue;
    const k = `${r.method}|${r.qid}`;
    const stamped = Number.isFinite(Number(r.attempt)) ? Number(r.attempt) : 0;
    m.set(k, Math.max((m.get(k) ?? 0) + 1, stamped));
  }
  return m;
}

/** LAST attempt per (method,qid) — file (append) order wins; the report rule. */
function lastAttemptMap(rows) {
  return lastWins(rows, r => (r && r.method && r.qid ? `${r.method}|${r.qid}` : null));
}

/** Resume v2: cells whose LAST attempt is ok:true or void:true are DONE. */
function pendingCells(rows, cells) {
  const last = lastAttemptMap(rows);
  return cells.filter(c => {
    const r = last.get(`${c.method}|${c.qid}`);
    return !(r && (r.ok === true || r.void === true));
  });
}

/**
 * Fail-reason bucket of a record: "timeout" | "empty" | "stall" |
 * "harness-error" | "other", or null when the record is not a failure
 * (ok or done-as-void). Handles BOTH record shapes: v1 (note only) and v2
 * (errorMessage + stopReason + …).
 */
function classifyFail(r) {
  if (!r || r.ok === true || r.void === true) return null;
  const note = String(r.note ?? "");
  const err = String(r.errorMessage ?? "");
  if (note.startsWith("ERROR (harness")) return "harness-error";
  if (note.startsWith("stall:") || err.startsWith("stall:")) return "stall";
  if (r.timedOut === true || TIMEOUT_NOTE.test(note)) return "timeout";
  if (note === "empty answer") return "empty";
  return "other";
}

/**
 * Per-method attempt + latest-failure statistics over ALL attempt lines
 * (attempts count every results.jsonl line — v1 lines included; fail buckets
 * classify the LATEST attempt per cell only).
 */
function computeAttemptStats(results, methodDefs, qids) {
  const last = lastAttemptMap(results);
  const counts = attemptCounts(results);
  return methodDefs.map(md => {
    let attempts = 0;
    let maxAttempts = 0;
    const cellsRun = new Set();
    for (const r of results) {
      if (!r || r.method !== md.name || !r.qid) continue;
      cellsRun.add(r.qid);
      attempts++;
    }
    const hist = Object.fromEntries(FAIL_BUCKETS.map(b => [b, 0]));
    let failures = 0;
    for (const qid of qids) {
      const a = counts.get(`${md.name}|${qid}`) ?? 0;
      if (a > maxAttempts) maxAttempts = a;
      const bucket = classifyFail(last.get(`${md.name}|${qid}`));
      if (bucket) { hist[bucket]++; failures++; }
    }
    return {
      method: md.name,
      cells: qids.length,
      cellsRun: cellsRun.size,
      attempts,
      maxAttempts,
      meanAttempts: cellsRun.size ? attempts / cellsRun.size : null,
      failures,
      hist,
    };
  });
}

/** Recorded model strings per method (last attempt per cell) + conflict flag. */
function modelSummary(results, questions, methodDefs) {
  const last = lastAttemptMap(results);
  const byMethod = new Map();
  for (const md of methodDefs) {
    const set = new Set();
    for (const q of questions) {
      const r = last.get(`${md.name}|${q.id}`);
      if (r) set.add(typeof r.model === "string" && r.model ? r.model : "(unrecorded)");
    }
    byMethod.set(md.name, [...set].sort());
  }
  const all = new Set();
  for (const s of byMethod.values()) for (const v of s) all.add(v);
  return { byMethod, all: [...all].sort(), conflicting: all.size > 1 };
}

/** "model(s) used" report lines + the LOUD comparability warning if mixed. */
function modelsUsedLines(ms) {
  if (!ms.conflicting) {
    return [`- model(s) used: \`${ms.all.join("`, `")}\` — identical for every method/cell.`];
  }
  const per = [...ms.byMethod.entries()].map(([m, models]) =>
    `${m} ⇒ ` + models.map((x) => "`" + x + "`").join("/"));
  return [
    `- **⚠️⚠️ MODELS DIFFER ACROSS METHODS — timing/token comparability CAVEAT**: \`recorded model strings: ${per.join("; ")}\``,
    "  The methods did NOT resolve the same model — token counts and wall times are NOT apples-to-apples; re-run the sweep under one model before ranking.",
  ];
}

/**
 * The boxed diagnostic block for one diagnose attempt — PURE over its inputs
 * (record + payload text) so --fixture pins the exact fields it must show.
 */
function formatDiagnoseBox(rec, payload) {
  const W = 78;
  const bar = `+${"-".repeat(W - 2)}+`;
  const row = (s) => `| ${s.padEnd(W - 4)} |`;
  const s = (v, fb = "(none)") => (v === null || v === undefined || v === "" ? fb : String(v));
  const q = (v) => JSON.stringify(s(v));
  const bucket = classifyFail(rec);
  const status = rec.ok === true ? "ok" : rec.void === true ? "void" : "FAILED";
  const text = typeof payload === "string" ? payload : "";
  const preview = text.length
    ? (text.length > 120 ? `${JSON.stringify(text.slice(0, 120))}… (${text.length} chars total)` : JSON.stringify(text))
    : "(empty payload)";
  return [
    bar,
    row(`DIAGNOSE ${rec.method} / ${rec.qid}  —  attempt #${s(rec.attempt, "?")} (${status})`),
    bar,
    row(`result   : ok=${rec.ok ? 1 : 0} void=${rec.void ? 1 : 0} timedOut=${rec.timedOut ? 1 : 0} bucket=${bucket ?? "-"}`),
    row(`model    : ${s(rec.model)}`),
    row(`stop     : stopReason=${s(rec.stopReason)}  exitCode=${s(rec.exitCode)}`),
    row(`tokens   : in=${s(rec.tokensIn, "0")} out=${s(rec.tokensOut, "0")}  wall=${s(rec.wallMs, "?")} ms`),
    row(`errMsg   : ${q(rec.errorMessage)}`),
    row(`note     : ${q(rec.note)}`),
    row(`stderr   : ${q(rec.stderrTail)}`),
    row(`payload  : ${preview}`),
    bar,
  ];
}

// ─── small pure helpers ───────────────────────────────────────────────────────

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
const round1 = (n) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
const fmtInt = (n) => (n === null || n === undefined ? "n/a" : String(Math.round(n)));
const fmtK = (n) => {
  if (n === null || n === undefined) return "n/a";
  if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
};
const fmtMs = (ms) => {
  if (ms === null || ms === undefined) return "n/a";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
};
const fmtRank = (r) => (r === null || r === undefined ? "n/a" : (Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")));
const fmtScore = (s) => (s === null || s === undefined ? "n/a" : s.toFixed(2));
const isVoidNote = (note) => typeof note === "string" && note.includes(VOID_MARK);

/** Append-only JSONL writer. */
function appendJsonl(path, obj) {
  appendFileSync(path, JSON.stringify(obj) + "\n", "utf-8");
}

/**
 * Tolerant JSONL reader — the file is append-only across resumed invocations,
 * so a half-written last line (interrupted run) must never break a re-run:
 * unparseable lines are dropped (counted) instead of throwing.
 */
function readJsonl(path) {
  const rows = [];
  let dropped = 0;
  if (!existsSync(path)) return { rows, dropped };
  const text = readFileSync(path, "utf-8");
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { rows.push(JSON.parse(t)); } catch { dropped++; }
  }
  return { rows, dropped };
}

/** First-wins … last-wins dedupe: later entries overwrite earlier ones. */
function lastWins(rows, keyOf) {
  const m = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (k) m.set(k, r);
  }
  return m;
}

/** In-topic suite questions (corpus !== "unrelated") in suite order. */
function loadQuestions() {
  const suite = JSON.parse(readFileSync(SUITE_PATH, "utf-8"));
  return (suite.questions ?? []).filter(q => q.corpus !== "unrelated");
}

function limitList(list, limit) {
  if (limit === undefined || limit === null || !Number.isFinite(limit) || limit < 0) return list;
  return list.slice(0, limit);
}

// ─── deterministic blind shuffle (judge label assignment) ─────────────────────

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** qid-seeded Fisher-Yates → the labeled payload order (A, B, C, …). Deterministic + blind. */
function seededShuffle(arr, qid) {
  const rnd = mulberry32(fnv1a(`ab2-judge|${qid}`));
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ─── judge parse / validation (pure — exercised directly by --fixture) ───────

/**
 * Strict extraction of the score lines. Anchored per line: ONLY
 * `A 4.5/6`-shaped lines count (verbatim — fences around a label's line would
 * make it not match). Non-matching chatter lines are ignored; success requires
 * EVERY label of the EXPECTED set (one per method with a payload) exactly
 * once — labels outside the expected set are ignored — finite score ≤
 * denominator, integer denom > 0. Returns {ok, byLabel, reason}.
 */
function parseJudgeRaw(raw, expected = LABELS) {
  const byLabel = {};
  const dupes = [];
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const m = JUDGE_LINE.exec(t);
    if (!m) continue; // prose / fences / chatter — never parsed as a score
    const label = m[1];
    const score = Number(m[2]);
    const denom = Number(m[3]);
    if (!Number.isFinite(score) || score < 0 || !Number.isInteger(denom) || denom <= 0) {
      return { ok: false, byLabel: null, reason: `invalid numeric on line "${t}"` };
    }
    if (expected.includes(label) && byLabel[label]) dupes.push(label);
    byLabel[label] = { score, denom };
  }
  const missing = expected.filter(l => !byLabel[l]);
  if (missing.length) return { ok: false, byLabel: null, reason: `missing label line(s): ${missing.join(",")}` };
  if (dupes.length) return { ok: false, byLabel: null, reason: `duplicate label line(s): ${[...new Set(dupes)].join(",")}` };
  const over = expected.find(l => byLabel[l].score > byLabel[l].denom);
  if (over) return { ok: false, byLabel: null, reason: `score > denominator on ${over}` };
  return { ok: true, byLabel, reason: null };
}

/**
 * Sanity gate: EVERY denominator of the EXPECTED label set must equal the
 * keyFact count of the question.
 */
function checkDenoms(byLabel, nKeyFacts, expected = LABELS) {
  const bad = expected.filter(l => byLabel[l].denom !== nKeyFacts);
  if (bad.length) {
    return {
      ok: false,
      reason: `denominator mismatch (expected ${nKeyFacts}): ` +
        bad.map(l => `${l}=${byLabel[l].denom}`).join(", "),
    };
  }
  return { ok: true, reason: null };
}

/**
 * One judge attempt (parse → sanity → method-keyed fractions).
 * NEVER invents a score: any failure returns {judged:false, scores:null, reason}.
 */
function judgeAttempt(raw, mapping, nKeyFacts, expected = LABELS) {
  const parsed = parseJudgeRaw(raw, expected);
  if (!parsed.ok) return { judged: false, scores: null, reason: parsed.reason };
  const den = checkDenoms(parsed.byLabel, nKeyFacts, expected);
  if (!den.ok) return { judged: false, scores: null, reason: den.reason };
  const scores = {};
  for (const label of expected) {
    scores[mapping[label]] = parsed.byLabel[label].score / parsed.byLabel[label].denom;
  }
  return { judged: true, scores, reason: null, nKeyFacts };
}

// ─── ranking (pure — exercised directly by --fixture) ─────────────────────────

/**
 * 1 = best rank; direction "desc" (higher better) or "asc" (lower better);
 * nulls rank as WORST; exact ties share the average of their positions.
 */
function rankAverage(values, dir) {
  const n = values.length;
  const worse = dir === "desc" ? -Infinity : Infinity;
  const items = values.map((v, i) => ({
    i,
    v: (v === null || v === undefined || !Number.isFinite(v)) ? null : v,
  }));
  const val = (x) => (x.v === null ? worse : x.v);
  items.sort((a, b) => (val(a) === val(b) ? a.i - b.i : dir === "desc" ? val(b) - val(a) : val(a) - val(b)));
  const ranks = new Array(n).fill(1);
  let pos = 0;
  while (pos < n) {
    const t = val(items[pos]);
    let end = pos;
    while (end + 1 < n && val(items[end + 1]) === t) end++;
    const avg = ((pos + 1) + (end + 1)) / 2;
    for (let k = pos; k <= end; k++) ranks[items[k].i] = avg;
    pos = end + 1;
  }
  return ranks;
}

/**
 * Composite rank: mean of the 3 metric ranks (equal weight), ordered ASC
 * (lower = better), ties (same composite AND same completeness) share the
 * average rank — the completeness tie-break separates otherwise-equal
 * composites. Returns an array aligned with `per`.
 */
function compositeRanks(per) {
  const items = per.map((m, i) => ({
    i,
    composite: (m.compRank + m.tokRank + m.timeRank) / 3,
    completeness: m.completeness ?? -1,
  }));
  items.sort((a, b) =>
    (a.composite - b.composite) ||
    (b.completeness - a.completeness) ||
    (a.i - b.i));
  const close = (x, y) => Math.abs(x - y) < 1e-9;
  const ranks = new Array(items.length).fill(1);
  let pos = 0;
  while (pos < items.length) {
    const c = items[pos].composite;
    const k = items[pos].completeness;
    let end = pos;
    while (end + 1 < items.length &&
      close(items[end + 1].composite, c) &&
      close(items[end + 1].completeness, k)) end++;
    const avg = ((pos + 1) + (end + 1)) / 2;
    for (let p = pos; p <= end; p++) ranks[items[p].i] = avg;
    pos = end + 1;
  }
  return ranks;
}

// ─── report model (pure — exercised directly by --fixture) ───────────────────

function computeMetrics({ results, judgeRows, questions, methodDefs = METHOD_DEFS }) {
  const methods = methodDefs.map(m => m.name);
  const rowMap = lastWins(results, r => (r && r.method && r.qid ? `${r.method}|${r.qid}` : null));
  const judgeMap = lastWins(judgeRows, j => (j && j.qid ? j.qid : null));
  const qids = questions.map(q => q.id);

  const per = methods.map(name => {
    const rows = qids.map(qid => rowMap.get(`${name}|${qid}`)).filter(Boolean);
    const tokens = rows.map(r => num(r.tokensIn) + num(r.tokensOut));
    const wall = rows.map(r => num(r.wallMs));
    const bytes = rows.map(r => num(r.payloadBytes));
    const judged = qids.map(qid => {
      const j = judgeMap.get(qid);
      if (!j || j.judged !== true || !j.scores) return null;
      const s = j.scores[name];
      return typeof s === "number" && Number.isFinite(s) ? s : null;
    }).filter(v => v !== null);
    return {
      method: name,
      label: METHOD_LABEL.get(name) ?? name,
      nRows: rows.length,
      nJudged: judged.length,
      completeness: judged.length ? mean(judged) : null,
      tokensMean: tokens.length ? mean(tokens) : null,
      tokensInMean: rows.length ? mean(rows.map(r => num(r.tokensIn))) : null,
      tokensOutMean: rows.length ? mean(rows.map(r => num(r.tokensOut))) : null,
      timeMeanMs: wall.length ? mean(wall) : null,
      timeMedianMs: wall.length ? median(wall) : null,
      payloadKbMean: bytes.length ? mean(bytes) / 1024 : null,
    };
  });

  const compRanks = rankAverage(per.map(m => m.completeness), "desc");
  const tokRanks = rankAverage(per.map(m => m.tokensMean), "asc");
  const timeRanks = rankAverage(per.map(m => m.timeMeanMs), "asc");
  per.forEach((m, i) => {
    m.compRank = compRanks[i];
    m.tokRank = tokRanks[i];
    m.timeRank = timeRanks[i];
    m.composite = (compRanks[i] + tokRanks[i] + timeRanks[i]) / 3;
  });
  const compRanksOverall = compositeRanks(per);
  per.forEach((m, i) => { m.compositeRank = compRanksOverall[i]; });

  // v2 diagnosis add-ons (additive — every table above is unchanged):
  // per-method attempt counts (all attempt lines) + latest-attempt fail
  // histogram + the recorded model strings per method.
  const attemptStats = computeAttemptStats(results, methodDefs, qids);
  const models = modelSummary(results, questions, methodDefs);

  return { per, qids, rowMap, judgeMap, attemptStats, modelSummary: models };
}

function mdTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(String(h).length, ...rows.map(r => String(r[i]).length)));
  const line = (cells) => "| " + cells.map((c, i) => String(c).padEnd(widths[i])).join(" | ") + " |";
  const sep = "|" + widths.map(w => "-".repeat(w + 2)).join("|") + "|";
  return [line(headers), sep, ...rows.map(line)].join("\n");
}

/**
 * Main-table `timeouts` cell: last-attempt FAILED-cell count + its fail-bucket
 * breakdown in parentheses — `0`, `1 (1 timeout)`, `2 (1 timeout, 1 empty)`.
 * Every timedOut cell IS a failure, so pure-timeout methods read exactly
 * `N (N timeout)`; any other failure kind (empty/stall/harness-error/other)
 * is itemized by the parenthetical (FAIL_BUCKETS order = timeout, empty, …).
 */
function failureCell(a) {
  if (!a || !a.failures) return "0";
  const parts = FAIL_BUCKETS.filter(b => (a.hist?.[b] ?? 0) > 0)
    .map(b => `${a.hist[b]} ${b}`);
  return `${a.failures} (${parts.join(", ")})`;
}

/**
 * The AUTHORITATIVE process catalog — one entry per benchmark method/profile.
 * Mechanics wording is spec-fixed: formatting only, never reworded. Rendered
 * as its OWN section BEFORE every table.
 */
const PROCESS_CATALOG = [
  "- `all-grep-full` — THE REFERENCE ROW: the same all-grep corpus researcher driven by a completeness-first annex commanding whole-file reads and exhaustion of every bearing fact with verbatim decisive lines — the intended path to completeness ≈ 1 and the benchmark's ceiling anchor. Budget 600 s in the benchmark (production: the hook's 900 s timeout).",
  "- `okf-wiki` — same parent plan + deterministic parent-side TF-IDF shortlist (top-10 concept files embedded in the prompt); 4-stage funnel (map index.md → read WHOLE shortlists → grep gaps → one-hop link expansion) with trust rules (verified preferred, stale flagged, BOTH sides of conflicts under ## Conflicts, trash never cited); payload uncapped since 2026-10-18, cite requires the decisive verbatim line.",
  "- `okf-agent` — ROUTER (current DEFAULT): okf plan matched → runs the WIKI pipe FIRST (the same TF-IDF shortlist + 4-stage funnel as okf-wiki — user decision 2026-10-18); else quick-probes tracked resources and relays ONE answer from a grep-all-rag research child; payload uncapped.",
  "- `grep-vector` — the corpus researcher WITH the semantic index: alongside exact grep/read it wields rag_query (hybrid BM25+vector search over C:\\Users\\connessn\\.pi\\rag — returns chunks with file, line range, bm25/vector/hybrid scores, preview; budget 8 calls/run) and rag_expand (pull a hit's surrounding context; 8 calls/run), following semantic recall → context expansion → file verification; payload cap removed globally (2026-10-18) like every method.",
];

/**
 * Full REPORT.md renderer. Pure over its inputs (files: shown in the footer).
 * Returns {md, main, metrics} — `main` = the main-table section for stdout.
 */
function renderReport({ results, judgeRows, questions, generatedAt, files, methodDefs = METHOD_DEFS }) {
  const { per, qids, rowMap, judgeMap, attemptStats: aStats, modelSummary: ms } =
    computeMetrics({ results, judgeRows, questions, methodDefs });
  const byName = new Map(per.map(m => [m.method, m]));
  const methods = per.map(m => m.method);
  const L = [];
  const M = [];

  // ── (a) header ──
  L.push("# /rag-subagent METHOD benchmark — REPORT", "");
  L.push(`- generated: ${generatedAt}`);
  L.push(`- questions used: ${qids.length} in-topic (corpus !== "unrelated") from tests/ab2/questions.json:`);
  L.push(`  ${qids.join(", ")}`);
  L.push(`- methods (RAG_PROFILES, config.ts): ${methodDefs.map(p => `\`${p.name}\` (${p.label})`).join(", ")}`);
  L.push(...modelsUsedLines(ms)); // "model(s) used" + LOUD warning if mixed
  L.push("");

  // ── (b) PROCESS CATALOG — BEFORE every table; mechanics text is
  // spec-authoritative (formatting only, never reworded) ──
  M.push("## Process catalog", "");
  M.push(...PROCESS_CATALOG);
  M.push("");

  // ── (c) MAIN table — user-facing, FIRST table, sorted by composite rank ──
  M.push("## Main table", "");
  const headers = ["#", "method", "relevance (completeness)", "tokens (in+out)", "full time", "timeouts"];
  const ordered = [...per].sort((a, b) =>
    (a.compositeRank - b.compositeRank) ||
    ((b.completeness ?? -1) - (a.completeness ?? -1))); // stable → original order on full ties
  const nJudgedQids = qids.filter(qid => {
    const j = judgeMap.get(qid);
    return Boolean(j && j.judged === true && j.scores);
  }).length; // denominator of the relevance cell: qids whose LATEST entry is judged:true
  const rows = ordered.map((m, i) => [
    String(i + 1),
    `\`${m.method}\``,
    m.completeness === null ? "n/a"                       // relevance = mean completeness, 2 decimals,
      : `${fmtScore(m.completeness)} (${m.nJudged}/${nJudgedQids})`, // + per-method judged coverage (n with a score / total judged qids)
    m.tokensMean === null ? "n/a" : fmtK(m.tokensMean),   // mean in+out, k-notation
    fmtMs(m.timeMeanMs),                                  // mean wall, human s/m
    failureCell(aStats.find(a => a.method === m.method)), // last-attempt failures + breakdown
  ]);
  M.push(mdTable(headers, rows), "");

  // ── (d) methodology + metrics — kept AFTER the main table ──
  M.push("## Methodology & metrics", "");
  M.push("- METHODOLOGY (v2 run cell): the direct spawn mirrors the production spawn options 1:1 — every run cell spawns through spawnRagSubagent with the exact options of runSubprocessOkfOnly (subprocessOkf.ts L792+) / runSubprocessGrep (subprocessGrep.ts L755+): planOkfRun void edge without spawning, buildOkfFreshnessHeader + the SAME per-variant system-prompt builders (okf-wiki shortlist pre-pass), buildOkfTask/buildGrepTask bodies, capOkfPayload budget, the production stall formula min(120_000, max(45_000, floor(timeoutMs/4))), timeout 300_000 ms (600_000 ms for the `all-grep-full` reference cell, whose threads-through variant re-renders the G prompt via buildGrepSystemPrompt(trackedPaths, variant) — cap lifted + completeness annex, stall stays the same formula → 120_000 ms; production: the hook's 900 s timeout), and resolveGrepModel(ragModel)+config.ragThinkingLevel model/thinking resolution. The ONLY intentional deviation: the harness records the FULL RagSubagentRun (model/stopReason/errorMessage/exitCode/stderr/tokens) instead of the production wrapper's SmokeRunResult — the SmokeRunResult narrowing is the v1 blind spot (it stripped every diagnosable field, which is how sweep v1 shipped 37/49 \"empty answer\"/silent-timeout records with zero state to read).");
  M.push("- metric definitions (exact):");
  M.push("  - **completeness** = blind judged fraction: per judged question, mean over keyFacts of (1 = fact present / 0.5 = partial / 0 = absent), divided by the keyFact count; the method score = mean over judged questions. Higher = better. Un-judged questions are excluded (n judged shown per method). The main table's relevance cell shows `mean (n-with-a-score / total judged qids)` — e.g. `0.97 (9/9)` — so a stale-or-thin mean is visible at a glance.");
  M.push("  - **tokens** = mean(tokensIn + tokensOut) over the LAST attempt of each cell (retry spend excluded — earlier attempts are not counted; failed/void last attempts INCLUDED — those tokens were still spent). Mean-in and mean-out shown separately. Lower = better.");
  M.push("  - **time** = runner wall clock ms (run.wallMs — v2 rows: the full RagSubagentRun; v1 rows: SmokeRunResult.wallMs): mean over the LAST attempt of each cell (retry spend excluded); median also shown below. Lower = better.");
  M.push("  - **NOTE** — tokens/time means use the LAST attempt per cell (retry spend excluded): a cell's retried attempts never double-count; their spend is surfaced by the attempt histogram below. The judged matrix reports the raw last value; failed/void last attempts stay IN the mean — those tokens were still spent.");
  M.push("  - **ranks**: 1 = best, per metric (completeness desc, tokens asc, time asc); exact ties share the average of their positions.");
  M.push("  - **composite** = mean of the 3 metric ranks (equal weight); ties broken by higher completeness.");
  M.push("");

  // ── (e) ranking detail — the full metric/rank/median/coverage tables ──
  M.push("## Ranking detail (ranks, composites, medians & coverage)", "");
  const headers2 = ["method", "completeness", "rank", "tokens mean (in+out)", "rank",
    "time mean ms", "rank", "composite rank", "payload kB mean"];
  const rows2 = per.map(m => [
    `\`${m.method}\``,
    fmtScore(m.completeness),
    fmtRank(m.compRank),
    m.tokensMean === null ? "n/a" : `${fmtInt(m.tokensMean)} (${fmtInt(m.tokensInMean)}+${fmtInt(m.tokensOutMean)})`,
    fmtRank(m.tokRank),
    fmtInt(m.timeMeanMs),
    fmtRank(m.timeRank),
    fmtRank(m.compositeRank),
    m.payloadKbMean === null ? "n/a" : m.payloadKbMean.toFixed(1),
  ]);
  M.push(mdTable(headers2, rows2), "");
  M.push("Medians, coverage & splits:", "");
  const covHeaders = ["method", "time median ms", "runs recorded", "judged questions", "mean payload bytes"];
  const covRows = per.map(m => [
    `\`${m.method}\``,
    fmtInt(m.timeMedianMs),
    `${m.nRows}/${qids.length}`,
    `${m.nJudged}/${qids.length}`,
    m.payloadKbMean === null ? "n/a" : fmtInt(m.payloadKbMean * 1024),
  ]);
  M.push(mdTable(covHeaders, covRows), "");

  // ── (c) per-question matrix ──
  M.push("## Per-question matrix", "");
  M.push(`Cell = **completeness | tokens (in+out) | wall time** per (method, question); \`—\` = no recorded run / not judged.`, "");
  const mxHeaders = ["method", ...qids];
  const mxRows = per.map(m => [`\`${m.method}\``, ...qids.map(qid => {
    const r = rowMap.get(`${m.method}|${qid}`);
    const j = judgeMap.get(qid);
    const comp = j && j.judged === true && j.scores && typeof j.scores[m.method] === "number"
      ? j.scores[m.method].toFixed(2) : "—";
    if (!r) return `${comp} | — | —`;
    const tok = num(r.tokensIn) + num(r.tokensOut);
    return `${comp} | ${fmtK(tok)} | ${fmtMs(num(r.wallMs))}`;
  })]);
  M.push(mdTable(mxHeaders, mxRows), "");

  // ── (d) hypothesis verdict ──
  M.push("## Hypothesis verdict", "");
  const ext = per.map(m => ({ method: m.method, v: (m.tokRank + m.timeRank) / 2 }));
  const maxExt = Math.max(...ext.map(e => e.v));
  const winners = ext.filter(e => Math.abs(e.v - maxExt) < 1e-9).map(e => e.method);
  const ag = byName.get("all-grep");
  const verdictYes = winners.includes("all-grep");
  const detail = ag
    ? `all-grep: tokens mean ${fmtInt(ag.tokensMean)} (rank ${fmtRank(ag.tokRank)}/${per.length}), ` +
      `time mean ${fmtInt(ag.timeMeanMs)} ms (rank ${fmtRank(ag.timeRank)}/${per.length}) ` +
      `→ extensiveness score ${fmtRank((ag.tokRank + ag.timeRank) / 2)} ` +
      `(mean of token & time ranks; higher = more extensive)`
    : "all-grep: no recorded runs";
  M.push(`- question: **is full-grep (all-grep) the MOST EXTENSIVE method?** (extensive = worse/higher on tokens AND time)`);
  const others = winners.filter(w => w !== "all-grep");
  const verdict = verdictYes
    ? (others.length
      ? `**YES** — all-grep is the most extensive (tied with ${others.join(", ")})`
      : `**YES** — all-grep is the most extensive method`)
    : `**NO** — the most extensive method here is **${winners.join(", ")}**`;
  M.push(`- verdict: ${verdict}`);
  if (ag) M.push(`- ${detail}`);
  M.push(`- for reference — extensiveness scores: ${ext.map(e => `${e.method}=${fmtRank(e.v)}`).join(", ")}`);
  M.push("");

  // ── (f) void / unrelated rows (SCOPED to the CONFIG method set — a
  // results-only / legacy method never renders here) ──
  M.push("## Void / unrelated rows", "");
  const voidRows = results.filter(r => r && methods.includes(r.method) && (r.void === true || isVoidNote(r.note)));
  if (voidRows.length) {
    M.push(mdTable(["method", "qid", "wallMs", "tokens", "note"],
      voidRows.map(r => [`\`${r.method}\``, String(r.qid), fmtInt(num(r.wallMs)),
        `${num(r.tokensIn)}/${num(r.tokensOut)}`, String(r.note ?? "")])), "");
  } else {
    M.push("- none — no run hit the void / \"nothing to inject\" edge (no in-topic question was judged unrelated by a method).", "");
  }
  const failRows = results.filter(r => r && methods.includes(r.method) && r.ok !== true && !(r.void === true || isVoidNote(r.note)));
  if (failRows.length) {
    M.push(`Non-ok runs (failures, ${failRows.length} — excluded from "void" but their tokens/time ARE in the aggregates):`, "");
    for (const r of failRows) {
      M.push(`- \`${r.method}\` / ${r.qid}: timedOut=${r.timedOut === true} note=${JSON.stringify(String(r.note ?? "").slice(0, 240))}`);
    }
    M.push("");
  }

  // ── (g) attempt / failure diagnostics (v2, ADDITIVE) ──
  M.push("## Attempt & failure statistics", "");
  M.push("- **attempts used** = every results.jsonl line for the method (v1 lines count as 1 attempt each; report reads the LAST attempt per cell for all metrics above).", "");
  M.push("- **fail buckets** classify the LATEST attempt per cell only — `timeout` = hard timeout, `empty` = agentEnd with an empty final message (\"empty answer\"), `stall` = silence watchdog kill, `harness-error` = harness try/catch; ok/void cells never bucket.", "");
  const anyOther = aStats.some(a => a.hist.other > 0);
  const atHeaders = ["method", "cells", "cells w/ run", "attempts used", "mean/cell", "max/cell", "timeout", "empty", "stall", "harness-error"]
    .concat(anyOther ? ["other"] : []);
  const atRows = aStats.map(a => [
    `\`${a.method}\``, String(a.cells), String(a.cellsRun), String(a.attempts),
    a.meanAttempts === null ? "n/a" : a.meanAttempts.toFixed(2), String(a.maxAttempts),
    String(a.hist.timeout), String(a.hist.empty), String(a.hist.stall), String(a.hist["harness-error"]),
  ].concat(anyOther ? [String(a.hist.other)] : []));
  M.push(mdTable(atHeaders, atRows), "");

  // ── (h) raw files ──
  M.push("## Raw files", "");
  for (const f of files) M.push(`- ${f}`);
  M.push("");
  M.push(`_Generated by tests/ab2/score-methods.mjs — report phase._`, "");

  const md = [...L, ...M].join("\n");
  return { md, main: M.slice(0, M.indexOf("## Per-question matrix")).join("\n"), metrics: { per, qids, attemptStats: aStats, modelSummary: ms } };
}

// ─── PHASE 1 — RUN ────────────────────────────────────────────────────────────

/**
 * spawnRagSubagent behind a managed tmp file (the judge uses the same
 * pattern). Never lets tmp-file cleanup break a run.
 */
async function spawnDirect(opts) {
  const { spawnRagSubagent, allocateRagTmpFile } = await import("../../spawnRagSubagent.ts");
  const tmpPath = allocateRagTmpFile();
  try {
    return await spawnRagSubagent({ ...opts, tmpPath });
  } finally {
    try { unlinkSync(tmpPath); } catch { /* tmp file best-effort cleanup */ }
  }
}

/**
 * Production outcome semantics of runVisibleSubagent (subprocessSmoke.ts)
 * applied to the FULL RagSubagentRun: void payload → {ok:false, void:true,
 * VOID_NOTE}; clean answer → ok; otherwise the exact production fail notes
 * (errorMessage → `timeout after N ms` → `empty answer` → `run not ok`).
 * Returns {ok, void, note, content}.
 */
function classifyRun(run, timeoutMs, isVoidPayload) {
  const finalText = String(run?.finalText ?? "").trim();
  if (!run) return { ok: false, void: false, note: "spawn produced no run object", content: "" };
  if (run.ok === true && finalText && isVoidPayload?.(finalText)) {
    return { ok: false, void: true, note: VOID_NOTE, content: finalText };
  }
  if (run.ok === true && finalText) return { ok: true, void: false, note: null, content: finalText };
  const note = run.errorMessage
    ?? (run.timedOut ? `timeout after ${timeoutMs} ms`
      : run.agentEnd ? "empty answer" : "run not ok");
  return { ok: false, void: false, note, content: "" };
}

/**
 * One (method, question) run cell — v2 DIRECT spawnRagSubagent. Mirrors EVERY
 * production spawn option (file-header DEVIATION paragraph): planOkfRun void
 * edge recorded WITHOUT spawning, the production prompt builders (freshness
 * header + per-variant system prompts incl. the okf-wiki shortlist pre-pass),
 * buildOkfTask/buildGrepTask bodies, capOkfPayload budget, the EXACT production
 * stall formula, and the production model/thinking resolution (index.ts
 * passes ragModel + thinkingLevel for BOTH entries — never an explicit
 * model; ctx.model undefined → GREP_MODEL). The ONLY deviation: the FULL
 * RagSubagentRun is recorded (model/stopReason/errorMessage/exitCode/
 * stderrTail) instead of the SmokeRunResult narrowing. NEVER throws: a throw
 * becomes an {ok:false, note:"ERROR (harness try/catch) …"} record so loops
 * always continue.
 */
async function runOne(method, q, config, ctx, attemptNo) {
  const t0 = Date.now();
  const base = { method, qid: q.id, attempt: attemptNo, ts: new Date().toISOString() };
  try {
    const { resolveGrepModel, GREP_THINKING_LEVEL } = await import("../../subprocessGrep.ts");
    // EXACTLY the production resolution (index.ts L320/L349: ragModel +
    // thinkingLevel from config; ctx.model undefined → GREP_MODEL fallback).
    const model = resolveGrepModel({ ctx, ragModel: config.ragModel });
    const thinkingLevel = config.ragThinkingLevel ?? GREP_THINKING_LEVEL;

    let agent, taskBody, isVoidPayload, capMax = 0, stallMs = 0;
    let timeoutMs = RUN_TIMEOUT_MS; // per-cell budget (all-grep-full overrides below)
    let recVariant = null; // recorded ONLY for cells that thread a production variant
    let okf = null;
    if (OKF_VARIANT_PROFILES.has(method)) {
      okf = await import("../../subprocessOkf.ts");
      const variant = okf.resolveOkfVariant(method);
      const plan = okf.planOkfRun(config.trackedPaths, q.text);
      if (plan.kind !== "run" && variant.profile !== "okf-agent") {
        // D3 edge: degraded result, NO SPAWN — recorded exactly as today.
        return {
          rec: {
            ...base, ok: false, void: true, timedOut: false, wallMs: 0,
            tokensIn: 0, tokensOut: 0, payloadBytes: 0, model,
            stopReason: null, errorMessage: null, exitCode: null,
            stderrTail: "", note: plan.note,
          },
          payload: "", run: null,
        };
      }
      let systemPrompt;
      if (plan.kind !== "run") {
        // okf-agent FALLBACK router branch (no header — nothing matched).
        systemPrompt = okf.buildOkfAgentFallbackSystemPrompt(config.trackedPaths);
        taskBody = okf.buildOkfAgentFallbackTask(q.text, config.trackedPaths);
      } else {
        const header = okf.buildOkfFreshnessHeader(
          plan.secondary ? [plan.dominant, plan.secondary] : [plan.dominant],
        );
        taskBody = okf.buildOkfTask(q.text);
        if (variant.profile === "okf-wiki" || variant.profile === "okf-agent") {
          // Router WIKI-FIRST (production, 2026-10-18): BOTH live profiles
          // render the wiki pipe — deterministic pre-pass (NO LLM) — SAME
          // call + placement as prod:
          const { shortlistWikiConcepts } = await import("../../wikiShortlist.ts");
          const shortlist = shortlistWikiConcepts(plan.dominant, okf.okfQueryTerms(q.text));
          systemPrompt = okf.buildOkfWikiSystemPrompt(plan, header, shortlist);
        } else {
          // Unreachable with the 2-row OKF_VARIANTS registry — belt mirroring
          // resolveOkfVariant's unknown-name fallback (okf-wiki, no shortlist).
          systemPrompt = okf.buildOkfWikiSystemPrompt(plan, header, []);
        }
      }
      agent = { systemPrompt, tools: variant.tools, model, thinkingLevel, filePath: "" };
      // EXACT production stall formula (okf-agent exception included):
      stallMs = variant.profile === "okf-agent"
        ? RUN_TIMEOUT_MS
        : stallFor(RUN_TIMEOUT_MS);
      capMax = variant.payloadMaxBytes; // 0 = UNCAPPED (okf-agent), cap skipped
      isVoidPayload = okf.isOkfUnrelated;
    } else {
      // G family — all-grep, the REFERENCE profile all-grep-full AND
      // the 8th hybrid profile grep-vector → the SAME production G
      // construction (subprocessGrep.ts L755+), with `variant` threaded through
      // EXACTLY like index.ts's `variant: dispatch.profile` →
      // runSubprocessGrep(opts.variant) → buildGrepSystemPrompt(trackedPaths,
      // variant) + grepToolsForVariant(variant). ONLY "all-grep-full" changes the
      // contract (caps removed globally 2026-10-18 + completeness-first annex);
      // "grep-vector" renders the VECTOR MODE annex and swaps the allowlist to
      // grepToolsForVariant → VECTOR_TOOLS (the G belt + rag_query/rag_expand,
      // handed to agent.tools VERBATIM — the harness NEVER strips them; the
      // child registers them through env PI_RAG_SUBAGENT=1); any other value —
      // undefined, "all-grep" — stays byte-identical classic G
      // dispatch (subprocessGrep.ts pins that).
      const dmod = await import("../../subprocessGrep.ts");
      if (method === FULL_VARIANT) {
        recVariant = FULL_VARIANT;
        timeoutMs = FULL_RUN_TIMEOUT_MS; // 600 000 — the ONLY run-cell budget override (the judge has its own 600 000 JUDGE_TIMEOUT_MS)
      } else if (method === VECTOR_VARIANT) {
        recVariant = VECTOR_VARIANT; // 300 000 kept (classic G budget) → stall formula at it = 75 000
      }
      agent = {
        systemPrompt: dmod.buildGrepSystemPrompt(config.trackedPaths, recVariant ?? undefined),
        tools: dmod.grepToolsForVariant(recVariant ?? undefined), // grep-vector → VECTOR_TOOLS incl. rag_query/rag_expand
        model, thinkingLevel, filePath: "",
      };
      taskBody = dmod.buildGrepTask(q.text);
      // EXACT production stall formula at THIS cell's timeout —
      // all-grep-full: 120_000; grep-vector / classic G: floor(300_000/4) = 75_000.
      stallMs = stallFor(timeoutMs);
      isVoidPayload = (t) => dmod.GREP_UNRELATED.test(t.trim());
    }

    const run = await spawnDirect({
      prompt: q.text,
      timeoutMs,
      stallMs,
      agent,
      taskBody,
    });
    const verdict = classifyRun(run, timeoutMs, isVoidPayload);
    let content = verdict.content;
    let note = verdict.note;
    if (verdict.ok && okf && capMax > 0) {
      const capped = okf.capOkfPayload(content, capMax);
      if (capped.truncated) {
        content = capped.content;
        note = capped.note ?? null;
      }
    }
    return {
      rec: {
        ...base,
        ok: verdict.ok,
        void: verdict.void,
        timedOut: run?.timedOut === true,
        wallMs: Number.isFinite(run?.wallMs) ? run.wallMs : Date.now() - t0,
        tokensIn: num(run?.tokensIn),
        tokensOut: num(run?.tokensOut),
        payloadBytes: Buffer.byteLength(content, "utf-8"),
        model, // the RESOLVED string handed to the child (--model)
        stopReason: run?.stopReason ?? null,
        errorMessage: run?.errorMessage ?? null,
        exitCode: run?.exitCode ?? null,
        stderrTail: String(run?.stderr ?? "").slice(-300),
        // evidence fields — ONLY on cells that thread a variant (all-grep-full,
        // grep-vector): variant + budget + the VERBATIM tools allowlist.
        ...(recVariant ? { variant: recVariant, timeoutMs, tools: agent.tools } : {}),
        note,
      },
      payload: content,
      run,
    };
  } catch (err) {
    const msg = err && err.stack ? String(err.stack) : String(err);
    const short = msg.split(/\r?\n/).slice(0, 6).join(" | ");
    return {
      rec: {
        ...base,
        ok: false,
        void: false,
        timedOut: false,
        wallMs: Date.now() - t0,
        tokensIn: 0,
        tokensOut: 0,
        payloadBytes: 0,
        model: null,
        stopReason: null,
        errorMessage: short,
        exitCode: null,
        stderrTail: "",
        note: `ERROR (harness try/catch): ${short}`,
      },
      payload: "",
      run: null,
    };
  }
}

/** Minimal ExtensionContext stub for scoring (pattern from run-grep-live.mjs —
 *  theme rendering is irrelevant here). `model: undefined` → resolveGrepModel
 *  falls through to the built-in GREP_MODEL deterministically. */
function makeStubCtx() {
  return {
    ui: {
      setWidget: () => {},
      setStatus: () => {},
      notify: () => {},
      onTerminalInput: () => () => {},
      getToolsExpanded: () => false,
      setToolsExpanded: () => {},
    },
    model: undefined,
  };
}

function payloadFileFor(method, qid) {
  return join(PAYLOAD_DIR, `${method}--${qid}.txt`);
}

function readPayload(method, qid) {
  const p = payloadFileFor(method, qid);
  if (!existsSync(p)) return null;
  try {
    const t = readFileSync(p, "utf-8");
    return t.trim().length ? t : null;
  } catch { return null; }
}

/**
 * The judge method set = the CONFIG method set (RAG_PROFILES — NEVER
 * results.jsonl keys): every config method WITH a payload for the qid, in
 * config order. A method present only in results.jsonl / payloads (legacy
 * rows of a REMOVED profile such as `grep5`) is EXCLUDED from the judge
 * payload mapping. `payloadOf` defaults to readPayload — injectable so
 * --fixture can probe the exclusion offline.
 */
function judgeMethodsFor(qid, payloadOf = readPayload) {
  return METHOD_NAMES.filter(m => payloadOf(m, qid) !== null);
}

/** Append one attempt record + its payload file (payload ALWAYS overwritten —
 *  even EMPTY content replaces a previous file so a retry's truth is never
 *  stale). Optional boxed diagnostics print after the one-line summary. */
function recordAttempt(rec, payload, { box = null } = {}) {
  try { writeFileSync(payloadFileFor(rec.method, rec.qid), payload ?? "", "utf-8"); }
  catch (e) { console.warn(`warn: payload write failed for ${rec.method}/${rec.qid}: ${String(e)}`); }
  appendJsonl(RESULTS_PATH, rec);
  console.log(
    `${rec.method} ${rec.qid} attempt=${rec.attempt ?? "?"} ok=${rec.ok ? 1 : 0} ms=${rec.wallMs} ` +
    `tokens=${rec.tokensIn}/${rec.tokensOut} bytes=${rec.payloadBytes} model=${rec.model ?? "?"}` +
    (rec.variant ? ` variant=${rec.variant}` : "") +
    (rec.timeoutMs ? ` timeout=${rec.timeoutMs}ms` : "") +
    (rec.tools ? ` tools=[${rec.tools.join(",")}]` : "") +
    `${rec.void ? " void" : ""}${rec.timedOut ? " timedOut" : ""}` +
    `${rec.stopReason ? ` stop=${rec.stopReason}` : ""}` +
    (rec.ok ? "" : ` note=${JSON.stringify(String(rec.note ?? "").slice(0, 160))}`));
  if (box) console.log(box);
}

async function phaseRun(methodArg, limit, rerun = false) {
  // Resolve the method set — strict: an unknown name never silently runs.
  let methods;
  if (methodArg === "all") {
    methods = [...METHOD_NAMES];
  } else {
    const hit = METHOD_NAMES.find(m => m.toLowerCase() === String(methodArg).toLowerCase());
    if (!hit) {
      console.error(`unknown method "${methodArg}" — valid: ${METHOD_NAMES.join(", ")} (or "all")`);
      process.exit(2);
    }
    methods = [hit];
  }
  const questions = limitList(loadQuestions(), limit);
  const config = loadConfig(); // read-only — NEVER saveConfig
  mkdirSync(PAYLOAD_DIR, { recursive: true });
  const { rows: prev, dropped } = readJsonl(RESULTS_PATH);
  if (dropped) console.warn(`warn: dropped ${dropped} unparseable line(s) in results.jsonl (half-written tail tolerated)`);
  const counts = attemptCounts(prev);
  const last = lastAttemptMap(prev);
  // RESUME v2: DONE = LAST attempt ok:true; done-as-void = LAST attempt
  // void:true; everything else is retried (attempt = #prior lines + 1).
  const isDone = (key) => {
    const r = last.get(key);
    return r !== undefined && (r.ok === true || r.void === true);
  };

  // The model label the runs themselves resolve (option-for-option identical
  // to the production call: ragModel from config, no explicit model).
  let model = null;
  try {
    const { resolveGrepModel } = await import("../../subprocessGrep.ts");
    model = resolveGrepModel({ ctx: makeStubCtx(), ragModel: config.ragModel });
  } catch { model = null; }

  console.log(`run phase (v2 DIRECT spawn): methods=[${methods.join(", ")}] questions=${questions.length}${limit !== undefined ? ` (limit ${limit})` : ""} timeout=${RUN_TIMEOUT_MS}ms${methods.includes(FULL_VARIANT) ? ` (${FULL_VARIANT}: ${FULL_RUN_TIMEOUT_MS}ms)` : ""} coolDown=${COOL_DOWN_MS}ms retryCool=${RETRY_COOL_MS}ms model=${model ?? "?"} rerun=${rerun ? 1 : 0} — sequential (1 child at a time)${rerun ? " — resume gate SKIPPED (every selected cell re-runs; append-only, latest attempt wins)" : ""}`);
  const ctx = makeStubCtx();
  let ran = 0;
  let skipped = 0;
  for (const method of methods) {
    for (const q of questions) {
      const key = `${method}|${q.id}`;
      // --rerun: the resume gate is SKIPPED — even an ok/void last attempt is
      // re-run and appended (append-only: report/judge follow the newest line).
      if (!rerun && isDone(key)) { skipped++; continue; }
      // max TWO attempts per invocation: initial + ONE automatic retry.
      for (let attemptIdx = 1; attemptIdx <= 2; attemptIdx++) {
        const attemptNo = (counts.get(key) ?? 0) + 1;
        const { rec, payload } = await runOne(method, q, config, ctx, attemptNo);
        recordAttempt(rec, payload);
        counts.set(key, attemptNo);
        ran++;
        await sleep(COOL_DOWN_MS); // cool-down AFTER every spawn
        if (rec.ok === true || rec.void === true) break;
        if (attemptIdx === 1) {
          console.log(`${method} ${q.id} not ok (${classifyFail(rec) ?? "unclassified"}) → auto-retry in ${RETRY_COOL_MS} ms`);
          await sleep(RETRY_COOL_MS);
        } else {
          console.log(`${method} ${q.id} still failing after 2 attempts this invocation — left for the next run (--diagnose prints the full box)`);
        }
      }
    }
  }
  console.log(`run phase done: ${ran} attempt(s) appended, ${skipped} cell(s) already done (ok/void) skipped → ${RESULTS_PATH}`);
}

// ─── PHASE 1b — DIAGNOSE (boxed re-run of failing cells) ─────────────────────

/**
 * `--diagnose [<method> <qid>]` — ONE fresh attempt per target cell (one
 * child at a time), appended to the SAME results.jsonl (append-only: NORMAL
 * attempt semantics, scoring state never rewritten), then the boxed
 * diagnostic: model / stopReason / tokens / wall / errMsg / stderrTail /
 * 120-char payload preview / attempt count. Never crashes — a broken cell
 * prints its box (harness bucket) and the loop continues.
 *   with <method> <qid> → exactly that cell (re-run even if its last attempt
 *                          is ok — either outcome is data)
 *   bare                → ONLY failing cells (last attempt neither ok nor void)
 */
async function phaseDiagnose(target) {
  const config = loadConfig(); // read-only
  const ctx = makeStubCtx();
  const { rows, dropped } = readJsonl(RESULTS_PATH);
  if (dropped) console.warn(`warn: dropped ${dropped} unparseable line(s) in results.jsonl`);
  const counts = attemptCounts(rows);
  const last = lastAttemptMap(rows);
  const questions = loadQuestions();

  let cells;
  if (target) {
    const hit = METHOD_NAMES.find(m => m.toLowerCase() === String(target.method).toLowerCase());
    if (!hit) {
      console.error(`--diagnose: unknown method "${target.method}" — valid: ${METHOD_NAMES.join(", ")}`);
      process.exit(2);
    }
    const q = questions.find(x => x.id === target.qid);
    if (!q) {
      console.error(`--diagnose: unknown qid "${target.qid}" — in-topic ids: ${questions.map(x => x.id).join(", ")}`);
      process.exit(2);
    }
    cells = [{ method: hit, q }];
  } else {
    cells = [];
    for (const method of METHOD_NAMES) {
      for (const q of questions) {
        const r = last.get(`${method}|${q.id}`);
        if (r && r.ok !== true && r.void !== true) cells.push({ method, q });
      }
    }
    if (!cells.length) {
      console.log("diagnose: no failing cells — every last attempt is ok/void (pass <method> <qid> to force one)");
      return;
    }
  }

  mkdirSync(PAYLOAD_DIR, { recursive: true });
  console.log(`diagnose: ${cells.length} cell(s) — ONE attempt each (no auto-retry), sequential, appending to ${RESULTS_PATH}`);
  let n = 0;
  for (const { method, q } of cells) {
    const attemptNo = (counts.get(`${method}|${q.id}`) ?? 0) + 1;
    let out;
    try {
      out = await runOne(method, q, config, ctx, attemptNo);
    } catch (err) { // belt & braces — runOne never throws
      console.error(`diagnose ${method}/${q.id}: unexpected throw — ${String(err)}`);
      continue;
    }
    const { rec, payload } = out;
    recordAttempt(rec, payload, { box: formatDiagnoseBox(rec, payload).join("\n") });
    counts.set(`${method}|${q.id}`, attemptNo);
    n++;
    await sleep(COOL_DOWN_MS);
  }
  console.log(`\ndiagnose done: ${n} cell(s) re-run — records appended (append-only, same JSONL) → ${RESULTS_PATH}`);
}

// ─── PHASE 2 — JUDGE (completeness) ─────────────────────────────────────────

/**
 * The STRICT scoring rules — the SINGLE source of that text: it goes into the
 * judge system prompt AND into the task file's `rules` field, so the child can
 * score from the file alone. Pure — exercised by --fixture.
 */
function judgeRulesText(labels) {
  return [
    "Per keyFact, per payload, award:",
    "  1   = the payload contained the fact's identifying info (identifier, value,",
    "        API name or equation — enough for a reader to answer)",
    "  0.5 = partial / adjacent information only",
    "  0   = the fact is absent from the payload",
    "The payload's score is the sum over ALL keyFacts. Ignore payload style,",
    "structure and wording. Be consistent across payloads.",
    "",
    "The denominator of EVERY score line is EXACTLY nKeyFacts — the keyFact",
    "count of the task (always ≥ 1) — NEVER 0. Write that number exactly.",
    "",
    "OUTPUT FORMAT — EXACTLY one line per label and nothing else (no markdown",
    "fences, no prose, no preamble, no explanations). every line uses ONLY",
    "digits and the fraction slash — the `A 3.5/4` shape, no prose on the line:",
    ...labels.map(l => `${l} <score>/<N>`),
  ].join("\n");
}

/**
 * Blind judge system prompt — unchanged in spirit, PLUS the pointer at the
 * task file (the payloads now live on disk, never in the spawn argv).
 */
function judgeSystemPrompt(labels, taskPath) {
  return [
    "You are a STRICT, BLIND completeness judge.",
    "",
    "You receive N keyFacts (ground truth about a documentation corpus) and",
    `${labels.length} retrieved payloads labeled ${labels[0]}-${labels[labels.length - 1]}. The labels are assigned by a RANDOM shuffle`,
    "and carry NO meaning — judge ONLY payload content against the keyFacts.",
    "",
    `The descriptor — keyFacts, nKeyFacts, the per-label payload pointers and these rules — is in ONE small JSON file: ${taskPath}`,
    "Read it FIRST with the read tool, then read EVERY payload file it lists",
    "(ONE read per label — they are plain text), THEN score. If a read comes",
    "back truncated, keep reading with the offset/limit options until you have",
    "every payload in full.",
    "",
    judgeRulesText(labels),
  ].join("\n");
}

/**
 * The SHORT task body handed to spawnRagSubagent (it becomes the LAST spawn
 * argv element — see spawnRagSubagent L437). It MUST stay tiny: only the
 * ABSOLUTE path, never payload content (Windows command line cap 32 767).
 */
function buildJudgeTaskBody(taskPath) {
  return [
    `Read ${taskPath} — the SMALL judge task descriptor (keyFacts, scoring rules, per-label payload pointers and BYTE SIZES).`,
    "Then read EVERY payload file it lists (ONE read each — plain text). If a payload file is larger than the read limit,",
    "read it in parts with offset/limit until the end (the descriptor lists each payload's byte size), then score each label per the rules.",
    "Output ONLY lines like `A 3.5/4` (denominator = nKeyFacts, NEVER 0), no fences, nothing else.",
  ].join(" ");
}

/**
 * Write the SPLIT judge task file — (a) a SMALL descriptor JSON
 * {nKeyFacts, keyFacts, rules, payloadFiles:{A:<abs path>, …},
 * payloadBytes:{A:<bytes>, …}} (< 10 KB — payload POINTERS + byte sizes only,
 * never payload bytes) beside the run artifacts, plus
 * (b) ONE plain-text payload file PER LABEL at <descriptor minus .json>/<label>.txt
 * (raw payload text as-is — UNCAPPED since the fair-comparison pass: a payload
 * MAY exceed 45 KB / the child's read limit, so the returned SHORT task body
 * tells the judge to page such files with offset/limit until the end).
 * Returns its SHORT task body. Shared by the judge phase and --fixture.
 */
function writeJudgeTaskFile(taskPath, q, mapping, payloads, labels = LABELS) {
  const payloadDir = judgePayloadDir(taskPath);
  mkdirSync(payloadDir, { recursive: true });
  const payloadFiles = {};
  const payloadBytes = {};
  for (const label of labels) {
    const file = join(payloadDir, `${label}.txt`);
    const text = String(payloads[mapping[label]] ?? "");
    writeFileSync(file, text, "utf-8");
    payloadFiles[label] = file;
    // UNCAPPED payloads may exceed the read limit — the byte size lets the
    // child know WHEN to page (blind: keyed by label, never by method).
    payloadBytes[label] = Buffer.byteLength(text, "utf-8");
  }
  const task = {
    nKeyFacts: q.keyFacts.length,
    keyFacts: q.keyFacts.map(kf => ({ fact: kf.fact, source: kf.source ?? null })),
    rules: judgeRulesText(labels),
    payloadFiles, // per-label POINTERS (label only — blind: no method names)
    payloadBytes, // per-label byte sizes (label only — blind: no method names)
  };
  writeFileSync(taskPath, JSON.stringify(task), "utf-8");
  return buildJudgeTaskBody(taskPath);
}

/** The per-label payload folder of one qid's split judge task (beside its descriptor). */
function judgePayloadDir(taskPath) {
  return taskPath.replace(/\.json$/i, "");
}

/** ONE blind, FILE-READING judge child (tools: ['read'] → reads the descriptor + every payload file it lists). Never throws. */
async function spawnJudgeChild(taskBody, labels = LABELS, taskPath = "") {
  const { spawnRagSubagent, allocateRagTmpFile } = await import("../../spawnRagSubagent.ts");
  const tmpPath = allocateRagTmpFile();
  try {
    return await spawnRagSubagent({
      prompt: `Blind completeness judge — score ${labels.length} labeled payloads against keyFacts.`,
      tmpPath,
      timeoutMs: JUDGE_TIMEOUT_MS,
      stallMs: JUDGE_STALL_MS,
      agent: { systemPrompt: judgeSystemPrompt(labels, taskPath), tools: ["read"], filePath: "" }, // read = the ONLY tool (task payloads live on disk)
      taskBody,
    });
  } finally {
    try { unlinkSync(tmpPath); } catch { /* tmp file best-effort cleanup */ }
  }
}

/**
 * On a judge timeout / raw-parse failure, print the RAW child output wrapped in
 * clear `-----` DELIMITERS beside the failure reason (console forensics — the
 * old run failed with only a bare reason string, un-diagnosable after the fact).
 * The judged:false record phaseJudge appends right after this is what makes the
 * rerun RESUME the qid (latest line judged:false → re-attempted on the next
 * --judge run; latest judged:true wins for scoring).
 */
function dumpJudgeFailure(qid, attempt, reason, raw) {
  const txt = String(raw ?? "").trim() || "(no output)";
  const head = `----- judge failure qid=${qid} attempt=${attempt} reason=${JSON.stringify(reason)}`;
  console.log(head);
  console.log(txt);
  console.log(`----- end judge failure qid=${qid} attempt=${attempt} (${txt.length} raw chars) — judged:false below resumes this qid on the next --judge run -----`);
}

async function phaseJudge(limit, force = false, only) {
  const questions = loadQuestions();
  const { rows: results, dropped: dRes } = readJsonl(RESULTS_PATH);
  const { rows: judgePrev, dropped: dJud } = readJsonl(JUDGE_PATH);
  if (dRes) console.warn(`warn: dropped ${dRes} unparseable line(s) in results.jsonl`);
  if (dJud) console.warn(`warn: dropped ${dJud} unparseable line(s) in judge.jsonl`);

  const judgedQids = new Set(judgePrev.filter(j => j.judged === true).map(j => j.qid));
  const eligible = questions.filter(q => judgeMethodsFor(q.id).length === METHOD_NAMES.length);
  const incomplete = questions.filter(q => !eligible.includes(q));
  if (incomplete.length) {
    console.log(`judge: ${incomplete.length} question(s) lack payloads for all ${METHOD_NAMES.length} methods — skipped (run the run phase first): ${incomplete.map(q => q.id).join(", ")}`);
  }
  let todo = force ? eligible : eligible.filter(q => !judgedQids.has(q.id));
  const onlyQids = String(only ?? "").split(",").map(s => s.trim()).filter(Boolean);
  if (onlyQids.length) {
    const onlySet = new Set(onlyQids);
    const unknown = onlyQids.filter(id => !eligible.some(q => q.id === id));
    if (unknown.length) console.warn(`warn: --only qid(s) not eligible (absent from the suite or payload-incomplete): ${unknown.join(", ")}`);
    todo = todo.filter(q => onlySet.has(q.id));
  }
  const queue = limitList(todo, limit);
  console.log(`judge phase: eligible=${eligible.length} judgedAlready=${judgedQids.size} todo=${queue.length} force=${force ? 1 : 0}${onlyQids.length ? ` only=${onlyQids.join(",")}` : ""}${limit !== undefined ? ` (limit ${limit})` : ""} — sequential, tools: [read], task: ${join(JUDGE_TASKS_DIR, "<qid>")}.json + ${join(JUDGE_TASKS_DIR, "<qid>", "<label>.txt")}, timeout=${JUDGE_TIMEOUT_MS}ms`);

  mkdirSync(RESULTS_DIR, { recursive: true });
  mkdirSync(JUDGE_TASKS_DIR, { recursive: true });
  for (const q of queue) {
    // One label per method WITH a payload for this qid — a complete question
    // has all METHOD_NAMES.length payloads → the full A–H set.
    const present = judgeMethodsFor(q.id);
    const labels = labelsForCount(present.length);
    const payloads = {};
    for (const m of present) payloads[m] = readPayload(m, q.id);
    const mapping = {}; // blind: qid-seeded shuffle of the methods → labels A, B, C, …
    const order = seededShuffle(present, q.id);
    labels.forEach((label, i) => { mapping[label] = order[i]; });
    const taskPath = join(JUDGE_TASKS_DIR, `${q.id}.json`);
    // Split task: keyFacts + rules + nKeyFacts + per-label payload POINTERS →
    // the SMALL descriptor; the payload TEXT → <qid>/<label>.txt (one read each
    // by the child). The argv never sees any of it.
    const taskBody = writeJudgeTaskFile(taskPath, q, mapping, payloads, labels);

    let rec = null;
    let lastReason = null;
    for (let attempt = 1; attempt <= 2 && !rec; attempt++) {
      let run = null;
      try {
        run = await spawnJudgeChild(taskBody, labels, taskPath);
      } catch (err) {
        lastReason = `judge child threw: ${String(err).split(/\r?\n/)[0]}`;
        continue;
      }
      if (!run || run.ok !== true || !(run.finalText ?? "").trim()) {
        lastReason = run
          ? (run.errorMessage ?? (run.timedOut ? `judge timed out after ${JUDGE_TIMEOUT_MS} ms`
            : `judge run not ok (exit=${run.exitCode}${run.stderr ? ` stderrTail=${JSON.stringify(String(run.stderr).slice(-300))}` : ""})`))
          : "judge produced no run object";
        dumpJudgeFailure(q.id, attempt, lastReason, run?.finalText);
        continue;
      }
      const attempt1 = judgeAttempt(run.finalText, mapping, q.keyFacts.length, labels);
      if (!attempt1.judged) {
        lastReason = attempt1.reason;
        dumpJudgeFailure(q.id, attempt, lastReason, run.finalText);
        continue;
      }
      rec = {
        qid: q.id,
        judged: true,
        scores: attempt1.scores,
        mapping,
        nKeyFacts: q.keyFacts.length,
        attempts: attempt,
        raw: run.finalText,
        ts: new Date().toISOString(),
      };
    }
    if (!rec) {
      rec = {
        qid: q.id,
        judged: false,
        scores: null,
        mapping,
        nKeyFacts: q.keyFacts.length,
        reason: lastReason ?? "unknown judge failure",
        ts: new Date().toISOString(),
      };
      appendJsonl(JUDGE_PATH, rec);
      // KEPT on purpose — the failed descriptor + its <qid>/ payload folder are
      // the forensics artifact of this judged:false line (rewritten on the next
      // --judge attempt; the judged:false record itself is what RESUMES the qid).
      console.log(`judge ${q.id} judged=0 reason=${JSON.stringify(rec.reason)} taskFile=${taskPath} payloadDir=${judgePayloadDir(taskPath)}`);
    } else {
      appendJsonl(JUDGE_PATH, rec);
      // Success: delete the WHOLE <qid> payload folder + its descriptor — best effort.
      try { rmSync(judgePayloadDir(taskPath), { recursive: true, force: true }); } catch { /* payload folder cleanup best-effort */ }
      try { unlinkSync(taskPath); } catch { /* descriptor gone on success — best effort */ }
      const s = METHOD_NAMES.map(m => `${m}=${rec.scores[m].toFixed(2)}`).join(" ");
      console.log(`judge ${q.id} judged=1 attempts=${rec.attempts} scores: ${s}`);
    }
  }
  console.log(`judge phase done → ${JUDGE_PATH}`);
}

// ─── PHASE 3 — REPORT ────────────────────────────────────────────────────────

function phaseReport() {
  const { rows: results, dropped: dRes } = readJsonl(RESULTS_PATH);
  const { rows: judgeRows, dropped: dJud } = readJsonl(JUDGE_PATH);
  if (dRes) console.warn(`warn: dropped ${dRes} unparseable line(s) in results.jsonl`);
  if (dJud) console.warn(`warn: dropped ${dJud} unparseable line(s) in judge.jsonl`);
  if (!existsSync(RESULTS_PATH)) console.warn(`warn: ${RESULTS_PATH} absent — report will be empty`);

  const questions = loadQuestions();
  let payloadCount = 0;
  try { if (existsSync(PAYLOAD_DIR)) payloadCount = readdirSync(PAYLOAD_DIR).length; }
  catch { payloadCount = 0; }

  const files = [
    `${RESULTS_PATH}  (run phase — append-only JSONL, ${results.length} line(s))`,
    `${JUDGE_PATH}  (judge phase — ${judgeRows.length} line(s))`,
    `${PAYLOAD_DIR}  (${payloadCount} payload file(s))`,
    `${REPORT_PATH}  (this report)`,
    `${fileURLToPath(import.meta.url)}  (harness)`,
    `${SUITE_PATH}  (suite)`,
  ];
  const out = renderReport({
    results,
    judgeRows,
    questions,
    generatedAt: new Date().toISOString(),
    files,
  });
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(REPORT_PATH, out.md, "utf-8");
  console.log(out.main);
  console.log(`\nreport written → ${REPORT_PATH}`);
}

// ─── hidden --fixture: offline validation of judge-parse + report logic ─────

async function runFixture() {
  const dir = mkdtempSync(join(tmpdir(), "ab2-method-scores-fixture-"));
  const problems = [];
  let checks = 0;
  const check = (name, cond, detail) => {
    checks++;
    if (!cond) problems.push(`${name}${detail ? ` — ${detail}` : ""}`);
  };
  try {
    // ── 1. judge-parse logic (offline, no spawn) ──
    const good = parseJudgeRaw("A 4/4\nB 4/4\nC 3.5/4\nD 2/4\nE 1/4\nF 2/4\nG 1/4\nH 3/4");
    check("judge accepts an 8-label parse (A-H)", good.ok === true, good.reason ?? "");
    const seven4 = "A 4/4\nB 4/4\nC 3.5/4\nD 2/4\nE 1/4\nF 2/4\nG 1/4";
    check("a 7-label (A-G) output passes ONLY an explicit A-G scope — the default scope is the 8-label A-H set",
      parseJudgeRaw(seven4, ["A", "B", "C", "D", "E", "F", "G"]).ok === true &&
      parseJudgeRaw(seven4).ok === false &&
      parseJudgeRaw(seven4).reason === "missing label line(s): H",
      JSON.stringify({ scoped: parseJudgeRaw(seven4, ["A", "B", "C", "D", "E", "F", "G"]).reason, default: parseJudgeRaw(seven4).reason }));
    check("parse: expected-set scoping — a 5-label (A-E) output passes ONLY an A-E scope",
      parseJudgeRaw("A 4/4\nB 4/4\nC 3.5/4\nD 2/4\nE 1/4").ok === false &&
      parseJudgeRaw("A 4/4\nB 4/4\nC 3.5/4\nD 2/4\nE 1/4", ["A", "B", "C", "D", "E"]).ok === true,
      parseJudgeRaw("A 4/4\nB 4/4\nC 3.5/4\nD 2/4\nE 1/4", ["A", "B", "C", "D", "E"]).reason ?? "");
    check("parse: chatter/fences around intact lines still extract",
      parseJudgeRaw("Here are my scores:\n```\nA 4/4\nB 4/4\nC 3.5/4\nD 2/4\nE 1/4\nF 2/4\nG 1/4\nH 3/4\n```").ok === true);
    check("parse: missing labels rejected", parseJudgeRaw("A 4/4\nB 4/4").ok === false);
    check("parse: duplicate label rejected",
      parseJudgeRaw("A 4/4\nA 3/4\nB 4/4\nC 3/4\nD 2/4\nE 1/4\nF 2/4\nG 1/4\nH 3/4").ok === false);
    check("parse: score > denominator rejected",
      parseJudgeRaw("A 9/4\nB 4/4\nC 3/4\nD 2/4\nE 1/4\nF 2/4\nG 1/4\nH 3/4").ok === false);
    check("parse: non-numeric score rejected",
      parseJudgeRaw("A 4..5/4\nB 4/4\nC 3/4\nD 2/4\nE 1/4\nF 2/4\nG 1/4\nH 3/4").ok === false);
    check("denom: mismatching keyFact count rejected",
      checkDenoms(parseJudgeRaw("A 4/6\nB 4/6\nC 3/6\nD 2/6\nE 1/6\nF 2/6\nG 1/6\nH 3/6").byLabel, 4).ok === false);
    check("denom: all equal passes", checkDenoms(good.byLabel, 4).ok === true);
    check("judgeAttempt: short output → judged:false + reason, scores never guessed",
      (() => { const a = judgeAttempt("A 3/4\nB 4/4", {}, 4); return a.judged === false && a.scores === null && typeof a.reason === "string"; })());
    check("judgeAttempt: denominator mismatch → judged:false",
      (() => {
        const labels = labelsForCount(METHOD_NAMES.length);
        const map = {}; labels.forEach((l, i) => { map[l] = METHOD_NAMES[i]; });
        const a = judgeAttempt("A 3/6\nB 4/6\nC 3/6\nD 2/6\nE 1/6\nF 3/6\nG 3/6\nH 3/6", map, 4);
        return a.judged === false && /denominator/i.test(a.reason) && a.scores === null;
      })());

    // ── 1b. v2 attempt bookkeeping / fail buckets / diagnose box (offline) ───
    check("classify: timeout bucket (timedOut flag)",
      classifyFail({ ok: false, timedOut: true, note: "timeout after 300000 ms" }) === "timeout");
    check("classify: empty bucket (agentEnd + empty final message)",
      classifyFail({ ok: false, note: "empty answer" }) === "empty");
    check("classify: stall bucket (v1 note AND v2 errorMessage)",
      classifyFail({ ok: false, note: "stall: no child output for 75000 ms" }) === "stall" &&
      classifyFail({ ok: false, timedOut: true, errorMessage: "stall: no child output for 75000 ms" }) === "stall");
    check("classify: harness-error bucket",
      classifyFail({ ok: false, note: "ERROR (harness try/catch): boom" }) === "harness-error");
    check("classify: ok and void records never bucketed",
      classifyFail({ ok: true }) === null && classifyFail({ ok: false, void: true, note: "nothing to inject" }) === null);
    const rsRows = [
      { method: "m-ok", qid: "q", ok: false, note: "empty answer" }, // v1 fail, later superseded…
      { method: "m-ok", qid: "q", ok: true },                        // …by an ok attempt
      { method: "m-void", qid: "q", ok: false, void: true, note: "nothing to inject" },
      { method: "m-fail", qid: "q", ok: false, note: "empty answer" }, // v1 shape, no attempt field
      { method: "m-fail2", qid: "q", attempt: 2, ok: false, note: "timeout after 300000 ms" },
    ];
    const pend = pendingCells(rsRows, [
      { method: "m-ok", qid: "q" }, { method: "m-void", qid: "q" },
      { method: "m-fail", qid: "q" }, { method: "m-fail2", qid: "q" },
    ]);
    check("resume v2: last ok / last void = DONE, last fail = RETRIED",
      pend.length === 2 && pend.map(c => c.method).join(",") === "m-fail,m-fail2", JSON.stringify(pend));
    check("resume v2: an earlier fail superseded by a later ok never re-runs",
      pend.every(c => c.method !== "m-ok"), JSON.stringify(pend));
    const ac = attemptCounts(rsRows);
    check("resume v2: attempts counted per cell (v1-shape lines count too)",
      ac.get("m-ok|q") === 2 && ac.get("m-fail2|q") === 2 && ac.get("m-void|q") === 1,
      JSON.stringify([...ac]));
    const boxRec = {
      method: "okf-wiki", qid: "fx_q1", attempt: 2, ok: false, void: false,
      timedOut: false, wallMs: 4788, tokensIn: 2809, tokensOut: 144,
      model: "alan/qwen-3.8-27b", stopReason: "length", errorMessage: "model said no",
      exitCode: 0, stderrTail: "stderr-tail".repeat(5), note: "empty answer",
    };
    const boxTxt = formatDiagnoseBox(boxRec, "P".repeat(300)).join("\n");
    check("diagnose box: every required field rendered",
      ["attempt #2", boxRec.model, "stopReason=length", "in=2809 out=144", "wall=4788 ms",
        "model said no", "empty answer", "stderr-tail", "FAILED"].every(s => boxTxt.includes(s)),
      boxTxt);
    check("diagnose box: payload preview capped at exactly 120 chars (+ total)",
      /P{120}\"… \(300 chars total\)/.test(boxTxt) && !/P{121}/.test(boxTxt),
      JSON.stringify(boxTxt.split("\n").find(l => l.includes("payload"))));
    check("diagnose box: empty payload rendered explicitly",
      formatDiagnoseBox(boxRec, "").join("\n").includes("(empty payload)"));

    // ── 2. synthetic all-method × 2-question fixture ──
    const kfs = (n) => Array.from({ length: n }, (_, i) => ({ fact: `fx fact ${i + 1}`, source: `fx.md, line ${i + 1}` }));
    const questions = [
      { id: "fx_q1", corpus: "ansys", complexity: "simple", text: "fixture q1", keyFacts: kfs(4) },
      { id: "fx_q2", corpus: "fedoo", complexity: "complex", text: "fixture q2", keyFacts: kfs(6) },
    ];
    // `synth-b` = the NEUTRAL name the fixture's synthetic `grep5` entry was
    // renamed to (fair-comparison pass) — a RESULTS-ONLY label, never a live
    // profile; only the 4 CONFIG methods ever reach the blind label mapping
    // (okf-only / okf-inline rows REMOVED 2026-10-18 and the all-grep row
    // removed by the 2026-10-18 PICKER CLEANUP — no live wantSplit key left).
    const wantSplit = { "synth-b": 1, "all-grep-full": 1, "grep-vector": 0.9, "okf-wiki": 0.75, "okf-agent": 0.6 };
    const judgePath = join(dir, "judge.jsonl");
    // File-read judge flow (offline, no spawn): keyFacts + rules + per-label
    // payload POINTERS go to <judge-tasks>/<qid>.json, payload text to
    // <judge-tasks>/<qid>/<label>.txt; the task body only names the descriptor.
    const taskDir = join(dir, "judge-tasks");
    mkdirSync(taskDir, { recursive: true });
    for (const q of questions) {
      const labels = labelsForCount(METHOD_NAMES.length);
      const mapping = {};
      const order = seededShuffle(METHOD_NAMES, q.id);
      labels.forEach((l, i) => { mapping[l] = order[i]; });
      const payloads = Object.fromEntries(METHOD_NAMES.map(m => [m, `fx payload ${m} for ${q.id}`]));
      // File-read flow, offline: same task-file write as the real judge phase.
      writeJudgeTaskFile(join(taskDir, `${q.id}.json`), q, mapping, payloads, labels);
      const N = q.keyFacts.length;
      const raw = labels.map(l => `${l} ${wantSplit[mapping[l]] * N}/${N}`).join("\n");
      const att = judgeAttempt(raw, mapping, N, labels);
      check(`judgeAttempt(${q.id}) judged`, att.judged === true, att.reason ?? "");
      // The judge writes exactly ONE label line per method (A-H): every method
      // the blind shuffle mapped to a label must map back to its exact score.
      for (const [label, m] of Object.entries(mapping)) {
        check(`judgeAttempt(${q.id}).scores[${m}] maps blind label ${label} back`,
          Math.abs((att.scores?.[m] ?? -1) - wantSplit[m]) < 1e-9,
          `got ${att.scores?.[m]}`);
      }
      check(`judgeAttempt(${q.id}): blind ${labels[0]}-${labels[labels.length - 1]} shuffle covers all ${METHOD_NAMES.length} methods`,
        Object.values(mapping).length === labels.length &&
        new Set(Object.values(mapping)).size === labels.length &&
        Object.values(mapping).every(m => METHOD_NAMES.includes(m)),
        JSON.stringify(mapping));
      appendJsonl(judgePath, { qid: q.id, judged: true, scores: att.scores, mapping, raw, ts: "fixture" });
    }

    // ── 2b. FILE-READ judge gate: payload bulk belongs to the SPLIT TASK FILES
    // (descriptor + one <label>.txt per payload), the spawn argv (task body) only
    // ever carries the descriptor path — the ENAMETOOLONG regression probe (8 × 64 KB
    // payloads in the current fixture, the old inline body would be ~520 KB for them,
    // far over the 32 767-char Windows cap) plus the 50 KB/2000-line single-file
    // read-tool cap probe (one big JSON used to be unreadable by the judge child).
    const bigLabels = labelsForCount(METHOD_NAMES.length);
    const bigMapping = {};
    seededShuffle(METHOD_NAMES, "fx_big").forEach((m, i) => { bigMapping[bigLabels[i]] = m; });
    const bigQ = { id: "fx_big", text: "fixture big", keyFacts: kfs(bigLabels.length) };
    const bigPayloads = Object.fromEntries(METHOD_NAMES.map(m => [m, "P".repeat(64 * 1024)]));
    const bigPath = join(taskDir, "fx_big.json");
    const bigBody = writeJudgeTaskFile(bigPath, bigQ, bigMapping, bigPayloads, bigLabels);
    const bigBack = JSON.parse(readFileSync(bigPath, "utf-8"));
    check(`judge taskBody < 2000 chars for a ${bigLabels.length}×64KB payload fixture`,
      bigBody.length < 2000 && bigBody === buildJudgeTaskBody(bigPath) &&
      !bigBody.includes("P".repeat(64)) &&
      bigBack.nKeyFacts === bigQ.keyFacts.length &&
      bigBack.keyFacts.length === bigLabels.length && typeof bigBack.rules === "string",
      `taskBody=${bigBody.length} chars, task bytes=${readFileSync(bigPath, "utf-8").length}`);
    const bigDescBytes = readFileSync(bigPath, "utf-8").length;
    const bigPayloadDir = judgePayloadDir(bigPath);
    check("judge task descriptor < 10 KB with per-label payload pointers",
      bigDescBytes < 10 * 1024 &&
      Object.keys(bigBack.payloadFiles ?? {}).length === bigLabels.length &&
      bigLabels.every(l => bigBack.payloadFiles[l] === join(bigPayloadDir, `${l}.txt`) &&
        existsSync(bigBack.payloadFiles[l]) &&
        readFileSync(bigBack.payloadFiles[l], "utf-8") === bigPayloads[bigMapping[l]]) &&
      !JSON.stringify(bigBack).includes("P".repeat(64)),
      `descriptor=${bigDescBytes} bytes, pointers=${JSON.stringify(bigBack.payloadFiles ?? null)}`);
    // UNCAPPED payloads may exceed the child's read limit (both fixtures carry
    // 64 KB payloads): the descriptor must list each payload's BYTE SIZE and
    // the task body must carry the offset/limit paging instruction.
    check("judge: one synthetic payload >50KB — descriptor lists its byte size + taskBody carries the offset/limit paging instruction",
      bigBack.payloadBytes &&
      bigLabels.every(l => bigBack.payloadBytes[l] === 64 * 1024) &&
      bigLabels.some(l => bigBack.payloadBytes[l] > 50 * 1024) &&
      bigBody.includes("larger than the read limit") &&
      bigBody.includes("offset/limit until the end") &&
      bigBody.includes("byte size"),
      JSON.stringify(bigBack.payloadBytes));

    // rank + composite logic (pure unit probes)
    const probe = [
      { method: "A", compRank: 3, tokRank: 3, timeRank: 3, completeness: 0.90 },
      { method: "B", compRank: 3, tokRank: 3, timeRank: 3, completeness: 0.50 },
      { method: "C", compRank: 1.5, tokRank: 1.5, timeRank: 1.5, completeness: 1.00 },
      { method: "D", compRank: 4, tokRank: 4, timeRank: 4, completeness: 0.10 },
      { method: "E", compRank: 1.5, tokRank: 1.5, timeRank: 1.5, completeness: 1.00 },
    ];
    const r = compositeRanks(probe);
    check("composite: best shared average rank (C,E → 1.5)", r[2] === 1.5 && r[4] === 1.5, JSON.stringify(r));
    check("composite: tie-broken by completeness (A 0.90 before B 0.50)", r[0] === 3 && r[1] === 4, JSON.stringify(r));
    check("composite: strictly worst last", r[3] === 5, JSON.stringify(r));
    // [10,10,5,7,null] asc → sorted 5,7,10,10,null → tie on positions 3+4 → 3.5
    const tied = rankAverage([10, 10, 5, 7, null], "asc");
    check("rankAverage: exact ties share the average position", tied[0] === 3.5 && tied[1] === 3.5, JSON.stringify(tied));
    check("rankAverage: null ranks as WORST (asc)", tied[4] === 5, JSON.stringify(tied));

    // half-written JSONL tail tolerance
    const brokenPath = join(dir, "broken.jsonl");
    writeFileSync(brokenPath, JSON.stringify({ qid: "ok-line" }) + "\n" + '{"method":"trunc', "utf-8");
    const readBack = readJsonl(brokenPath);
    check("readJsonl: half-written last line tolerated", readBack.rows.length === 1 && readBack.dropped === 1,
      JSON.stringify(readBack));

    // synthetic results: the 4 CONFIG methods × 2 qids (synth-b / grep5 /
    // all-grep legacy rows appended below)
    const resultsPath = join(dir, "results.jsonl");
    // A v1-shape attempt line (no attempt/stopReason/…) superseded below by a
    // later ok attempt: attempts MUST count it, metrics MUST take the last.
    appendJsonl(resultsPath, {
      method: "okf-wiki", qid: "fx_q1", ok: false, timedOut: false, void: false,
      wallMs: 1500, tokensIn: 106, tokensOut: 1, payloadBytes: 0,
      note: "empty answer", model: "fixture-model", ts: "fixture-v1",
    });
    const specs = {
      "okf-wiki":  { in: 5000, out: 1200, wall: 22000, bytes: 16384 },
      "okf-agent": { in: 7000, out: 1500, wall: 26000, bytes: 40960 },
      // renamed from the dead `grep5` label — the results-only SYNTHETIC row
      // (shares the old grep5 numbers; excluded from report + judge payloads)
      "synth-b":   { in: 34000, out: 6000, wall: 60000, bytes: 40960 },
      // the reference row: uncapped payload (64 KB here) + the 600 s budget ⇒
      // the DEAREST row — completeness ceiling AND extensiveness ceiling.
      "all-grep-full": { in: 60000, out: 9000, wall: 120000, bytes: 65536 },
      // the 8th profile: the hybrid corpus researcher — semantic recall gets
      // to the point CHEAPER than exhaustive grep (fewer tokens / faster wall
      // than the all-grep-full reference row) while staying LEANER than that
      // row's extensiveness ceiling.
      "grep-vector":   { in: 20000, out: 4000, wall: 45000, bytes: 15360 },
    };
    for (const m of METHOD_NAMES) {
      questions.forEach((q, qi) => {
        const s = specs[m];
        appendJsonl(resultsPath, {
          method: m, qid: q.id, attempt: 1, ok: true, timedOut: false, void: false,
          wallMs: s.wall + qi, tokensIn: s.in + qi, tokensOut: s.out + qi,
          payloadBytes: s.bytes, model: "fixture-model", stopReason: "stop",
          errorMessage: null, exitCode: 0, stderrTail: "", note: null, ts: "fixture",
        });
      });
    }
    // A still-failing LATEST attempt (v2 shape) → non-zero failure histogram.
    appendJsonl(resultsPath, {
      method: "okf-agent", qid: "fx_q1", attempt: 2, ok: false, timedOut: false,
      void: false, wallMs: 100, tokensIn: 0, tokensOut: 0, payloadBytes: 0,
      model: "fixture-model", stopReason: null, errorMessage: null, exitCode: 0,
      stderrTail: "", note: "empty answer", ts: "fixture",
    });
    // Methods present ONLY in results.jsonl: the synthetic `synth-b` row, the
    // LEGACY `grep5` rows of the pre-removal file (one of them FAILING so
    // the report's non-ok listing is probed too) and the HISTORICAL
    // `all-grep` rows the real results.jsonl still carries (the 2026-10-18
    // PICKER CLEANUP dropped the ROW, never the data). Report AND judge method
    // set must EXCLUDE all three — config-driven, never results.jsonl keys.
    for (const m of ["synth-b", "grep5", "all-grep"]) {
      questions.forEach((q, qi) => {
        const s = specs["synth-b"]; // the shared results-only numbers (old grep5 = classic all-grep)
        appendJsonl(resultsPath, {
          method: m, qid: q.id, attempt: 7, ok: true, timedOut: false, void: false,
          wallMs: s.wall + qi, tokensIn: s.in + qi, tokensOut: s.out + qi,
          payloadBytes: s.bytes, model: "fixture-model", stopReason: "stop",
          errorMessage: null, exitCode: 0, stderrTail: "", note: null, ts: "fixture-legacy",
        });
      });
    }
    appendJsonl(resultsPath, {
      method: "grep5", qid: "fx_q1", attempt: 8, ok: false, timedOut: false,
      void: false, wallMs: 90, tokensIn: 0, tokensOut: 0, payloadBytes: 0,
      model: "fixture-model", stopReason: null, errorMessage: null, exitCode: 0,
      stderrTail: "", note: "empty answer", ts: "fixture-legacy",
    });

    const resultsRows = readJsonl(resultsPath).rows;
    const judgeRows = readJsonl(judgePath).rows;
    const rendered = renderReport({
      results: resultsRows,
      judgeRows,
      questions,
      generatedAt: "FIXTURE",
      files: ["fixture files"],
    });
    const { metrics } = rendered;
    const pm = new Map(metrics.per.map(m => [m.method, m]));
    check(`report: ${METHOD_NAMES.length} methods × 2 rows recorded`, metrics.per.every(m => m.nRows === 2), JSON.stringify(metrics.per.map(m => [m.method, m.nRows])));
    check("report: completeness ranks of the 4 CONFIG methods (all-grep tie gone with the row)",
      pm.get("all-grep-full").completeness === 1 && pm.get("all-grep-full").compRank === 1 &&
      pm.get("grep-vector").compRank === 2 && pm.get("okf-wiki").compRank === 3 &&
      pm.get("okf-agent").compRank === 4,
      JSON.stringify(metrics.per.map(m => [m.method, m.compRank])));
    check("report + judge: a method present only in results.jsonl (legacy grep5 / synth-b / all-grep rows) is EXCLUDED — metric model + judge method set",
      pm.get("grep5") === undefined && pm.get("synth-b") === undefined &&
      pm.get("all-grep") === undefined &&
      metrics.per.length === METHOD_NAMES.length &&
      metrics.per.every(m => METHOD_NAMES.includes(m.method)) &&
      (() => {
        const present = judgeMethodsFor("fx_q1",
          (m) => (m === "grep5" || m === "synth-b" || m === "all-grep" ? "legacy payload" : "live payload"));
        return present.length === METHOD_NAMES.length &&
          !present.includes("grep5") && !present.includes("synth-b") && !present.includes("all-grep");
      })(),
      JSON.stringify(metrics.per.map(m => m.method)));
    // The synthetic twin (synth-b/grep5 rows mirror the legacy all-grep
    // numbers) never enters the metric model: the config-driven report scopes
    // every metric to the 4 CONFIG methods, so all-grep-full ranks ALONE at
    // 4 of 4 on BOTH metrics (results-only rows excluded — no identical row
    // left to tie).
    check("report: all-grep-full tokens + time ranks = 4 of 4 (legacy all-grep/grep5 results-only rows excluded)",
      pm.get("all-grep-full").tokRank === 4 && pm.get("all-grep-full").timeRank === 4,
      JSON.stringify([pm.get("all-grep-full").tokRank, pm.get("all-grep-full").timeRank]));
    // Composite ladder (4 methods; okf-agent's latest attempt is its KNOWN
    // failing one → 0 tokens/100 ms INCLUDED in its means, so it lands first).
    // The remaining tie-break logic is probed by the pure compositeRanks()
    // unit above; verify that no method shares a composite rank here as well.
    check("report: composite ladder = okf-agent, okf-wiki, grep-vector, all-grep-full; reference LAST (#4 of 4), all distinct",
      ["okf-agent", "okf-wiki", "grep-vector", "all-grep-full"]
        .every((m, i) => pm.get(m).compositeRank === i + 1) &&
      new Set(metrics.per.map(m => m.compositeRank)).size === metrics.per.length,
      JSON.stringify(metrics.per.map(m => [m.method, m.compositeRank])));
    check("report: blind judged completeness landed (okf-wiki = 0.75)",
      Math.abs(pm.get("okf-wiki").completeness - 0.75) < 1e-9,
      String(pm.get("okf-wiki").completeness));

    const fixtureReportPath = join(dir, "REPORT.md");
    writeFileSync(fixtureReportPath, rendered.md, "utf-8");
    const mdText = readFileSync(fixtureReportPath, "utf-8");
    check("report md: header present", mdText.includes("# /rag-subagent METHOD benchmark — REPORT"));
    check(`report md: main table present with all ${METHOD_NAMES.length} methods`,
      mdText.includes("## Main table") && METHOD_NAMES.every(m => mdText.includes(`\`${m}\``)));
    const mtDataRows = mdText.split(/\r?\n/).filter(l => /^\| \d+ \| `/.test(l));
    check(`report md: main table has exactly ${METHOD_NAMES.length} data rows incl. \`grep-vector\``,
      mtDataRows.length === METHOD_NAMES.length &&
      mtDataRows.some(l => l.includes("`grep-vector`")) &&
      mtDataRows.some(l => l.includes("`all-grep-full`")),
      JSON.stringify(mtDataRows));
    check("report md: per-question matrix present",
      mdText.includes("## Per-question matrix") && mdText.includes("fx_q1") && mdText.includes("fx_q2"));
    check("report md: hypothesis verdict answers the all-grep question",
      mdText.includes("## Hypothesis verdict") && mdText.includes("is full-grep (all-grep) the MOST EXTENSIVE"));
    check("report md: verdict = NO in fixture (the uncapped all-grep-full reference row is the most extensive)",
      /verdict: \*\*NO\*\* — the most extensive method here is \*\*all-grep-full\*\*/.test(mdText));
    check("report md: grep5 ≡ all-grep known-structure note GONE (section removed with the profile)",
      !mdText.includes("grep5") && !mdText.includes("Known structure"));
    check("report md: a method present only in results.jsonl (legacy grep5 / synth-b / all-grep rows) never renders — main table = the 4 config rows",
      !mdText.includes("grep5") && !mdText.includes("synth-b") &&
      !/^- `all-grep` /.test(mdText) &&
      mtDataRows.length === METHOD_NAMES.length,
      JSON.stringify(mdText.split(/\r?\n/).filter(l => l.includes("grep5") || l.includes("synth-b"))));
    // Consolidation pin (2026-10-18): the removed profiles must be ABSENT from
    // the process catalog AND from every rendered table row of REPORT.md.
    check("report md: removed profiles (okf-only / okf-inline) absent from catalog + report",
      !pm.has("okf-only") && !pm.has("okf-inline") &&
      !PROCESS_CATALOG.some(e => e.includes("`okf-only`") || e.includes("`okf-inline`")) &&
      !mdText.includes("`okf-only`") && !mdText.includes("`okf-inline`") &&
      !mdText.includes("INLINING CONTRACT"),
      JSON.stringify({
        catalog: PROCESS_CATALOG.map(e => e.slice(3, e.indexOf("`", 3))),
        hit: mdText.split(/\r?\n/).filter(l => l.includes("okf-only") || l.includes("okf-inline")),
      }));
    // PICKER CLEANUP pin (2026-10-18): the all-grep ROW left the picker — its
    // catalog entry is gone while the historical results.jsonl rows still
    // exist (auto-excluded by the config-driven report, asserted above).
    check("all-grep absent from catalog (row removed 2026-10-18) — catalog holds exactly the 4 config entries",
      !PROCESS_CATALOG.some(e => e.startsWith("- `all-grep` ")) &&
      PROCESS_CATALOG.length === METHOD_NAMES.length &&
      mdText.split(/\r?\n/).filter(l => /^- `[^`]+` — /.test(l))
        .every(l => METHOD_NAMES.includes(l.slice(3, l.indexOf("`", 3)))),
      JSON.stringify({
        count: PROCESS_CATALOG.length,
        names: PROCESS_CATALOG.map(e => e.slice(3, e.indexOf("`", 3))),
      }));
    check("report md: raw file list present", mdText.includes("## Raw files"));
    check("report md: attempt & failure statistics section carries the 4 buckets",
      mdText.includes("## Attempt & failure statistics") &&
      ["attempts used", "timeout", "empty", "stall", "harness-error"].every(t => mdText.includes(t)));
    check("report md: methodology note (direct spawn 1:1 + SmokeRunResult narrowing blind spot)",
      mdText.includes("mirrors the production spawn options 1:1") &&
      mdText.includes("SmokeRunResult narrowing is the v1 blind spot"));
    check("report md: model(s) used line present, no mixed-model warning for the uniform fixture",
      mdText.includes("model(s) used: `fixture-model`") && !mdText.includes("⚠️"));

    // ── v6 layout + spec pins (process catalog, FIRST main table, --force) ──
    check(`report md: '## Process catalog' precedes every table, lists exactly ${METHOD_NAMES.length} profile entries (grep5 entry REMOVED)`,
      mdText.includes("## Process catalog") &&
      mdText.indexOf("## Process catalog") < mdText.indexOf("## Main table") &&
      METHOD_NAMES.every(m => mdText.includes(`- \`${m}\` —`)) &&
      mdText.includes("THE REFERENCE ROW") && !mdText.includes("LABEL-ONLY") &&
      mdText.split(/\r?\n/).filter(l => /^- `[^`]+` — /.test(l)).length === METHOD_NAMES.length,
      JSON.stringify({ catalog: mdText.indexOf("## Process catalog"), main: mdText.indexOf("## Main table") }));
    check("report md: grep-vector catalog entry carries the semantic-index wording (rag_query budgets + rag_expand + verification order + global cap removal)",
      mdText.includes("- `grep-vector` — the corpus researcher WITH the semantic index:") &&
      mdText.includes("rag_query (hybrid BM25+vector search") &&
      mdText.includes("rag_expand (pull a hit's surrounding context; 8 calls/run)") &&
      mdText.includes("following semantic recall → context expansion → file verification") &&
      mdText.includes("payload cap removed globally (2026-10-18) like every method"),
      "grep-vector process-catalog entry incomplete");
    const mtHead = mdText.split(/\r?\n/).find(l => l.startsWith("| #")) ?? "";
    check("report md: new main table is FIRST with the exact spec columns in order",
      mdText.indexOf("## Main table") < mdText.indexOf("## Methodology & metrics") &&
      mdText.indexOf("## Main table") < mdText.indexOf("## Ranking detail") &&
      mdText.indexOf("## Main table") < mdText.indexOf("## Per-question matrix") &&
      mtHead.split("|").map(s => s.trim()).filter(Boolean).join("|") ===
        "#|method|relevance (completeness)|tokens (in+out)|full time|timeouts",
      mtHead);
    check("report md: main-table reference row = composite LAST (#4 of 4), 2-dp relevance + judged-count style `1.00 (2/2)`, k-notation, human time, failures cell",
      /^\| 4 \| `all-grep-full` \| 1\.00 \(2\/2\)\s+\| 69k\s+\| 2\.0m\s+\| 0\s+\|$/m.test(mdText) &&
      mdText.includes("1 (1 empty)"),
      JSON.stringify(mdText.split(/\r?\n/).filter(l => l.includes("all-grep-full") && l.startsWith("|"))));
    check("report md: methodology/metrics sit AFTER the main table and note LAST-attempt means (retry spend excluded)",
      mdText.indexOf("## Methodology & metrics") > mdText.indexOf("## Main table") &&
      mdText.includes("LAST attempt per cell (retry spend excluded)"));
    check("failureCell: spec example formats (0 / 1 (1 timeout) / 2 (1 timeout, 1 empty))",
      failureCell(null) === "0" &&
      failureCell({ failures: 1, hist: { timeout: 1 } }) === "1 (1 timeout)" &&
      failureCell({ failures: 2, hist: { timeout: 1, empty: 1 } }) === "2 (1 timeout, 1 empty)",
      JSON.stringify([failureCell({ failures: 1, hist: { timeout: 1 } }),
        failureCell({ failures: 2, hist: { timeout: 1, empty: 1 } })]));
    check("judge report semantics: LATEST judged:true entry wins per qid (append-only --force re-judge)",
      (() => {
        const mm = computeMetrics({
          results: [],
          judgeRows: [{ qid: "lw_q", judged: true, scores: { m: 0.25 } },
            { qid: "lw_q", judged: true, scores: { m: 1 } }],
          questions: [{ id: "lw_q" }],
          methodDefs: [{ name: "m", label: "M" }],
        });
        return mm.per.length === 1 && mm.per[0].completeness === 1 &&
          mm.judgeMap.get("lw_q").scores.m === 1;
      })());

    // v2 report add-ons (pure metrics surfaced by computeMetrics)
    const asMap = new Map(metrics.attemptStats.map(a => [a.method, a]));
    check("attemptStats: okf-wiki counts the superseded v1 line (3 attempts, max 2/cell)",
      asMap.get("okf-wiki").attempts === 3 && asMap.get("okf-wiki").maxAttempts === 2,
      JSON.stringify(asMap.get("okf-wiki")));
    check("attemptStats: okf-agent latest failure → exactly 1 empty bucket, others 0",
      asMap.get("okf-agent").hist.empty === 1 && asMap.get("okf-agent").failures === 1 &&
      asMap.get("okf-agent").hist.timeout === 0 && asMap.get("okf-agent").hist.stall === 0 &&
      asMap.get("okf-agent").hist["harness-error"] === 0,
      JSON.stringify(asMap.get("okf-agent")));
    check("attemptStats: all-grep-full latest attempts all ok (no failures) — results-only all-grep rows never bucket",
      asMap.get("all-grep-full").failures === 0 && asMap.get("all-grep") === undefined,
      JSON.stringify(asMap.get("all-grep-full")));
    check("modelSummary: uniform fixture model → NOT conflicting",
      metrics.modelSummary.conflicting === false && metrics.modelSummary.all.join(",") === "fixture-model",
      JSON.stringify(metrics.modelSummary));
    const uniformLines = modelsUsedLines(metrics.modelSummary);
    check("modelsUsedLines: uniform → single line, no warning",
      uniformLines.length === 1 && uniformLines[0].includes("model(s) used") &&
      !uniformLines[0].includes("⚠️"), JSON.stringify(uniformLines));
    const mixed = modelSummary(
      [...resultsRows, { method: "okf-wiki", qid: "fx_q2", ok: true, model: "other/model" }],
      questions, METHOD_DEFS);
    check("modelSummary: a differing recorded model → conflicting → LOUD warning",
      mixed.conflicting === true &&
      modelsUsedLines(mixed).some(l => l.includes("⚠️") && l.includes("comparability")),
      JSON.stringify(mixed));
  } catch (err) {
    problems.push(`unexpected fixture exception: ${err && err.stack ? err.stack : String(err)}`);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* self-clean best-effort */ }
  }

  if (problems.length) {
    console.log(`FAIL (fixture: ${checks} checks, ${problems.length} problem(s))`);
    for (const p of problems) console.log(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(`PASS (fixture: ${checks} checks — judge parse (A-H) + denominator gate + avg-rank ties + composite tie-break + v2 attempt/fail-bucket/resume/diagnose-box units + report builder incl. process catalog / FIRST main table / latest-wins judge; temp dir self-cleaned)`);
}

// ─── CLI dispatch ────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const getOpt = (name) => {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) return null; // present but value-less
  return v;
};
const parseLimit = (raw) => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`invalid --limit "${raw}" — expected a non-negative integer`);
    process.exit(2);
  }
  return n;
};

if (hasFlag("--fixture")) {
  await runFixture();
} else if (hasFlag("--judge")) {
  await phaseJudge(parseLimit(getOpt("--limit")), hasFlag("--force"), getOpt("--only"));
} else if (hasFlag("--report")) {
  phaseReport();
} else if (hasFlag("--diagnose")) {
  // bare → every failing cell; `<method> <qid>` → exactly that cell
  // (re-run even when its last attempt is ok — either outcome is data).
  const di = argv.indexOf("--diagnose");
  const pos = [];
  for (let k = di + 1; k < argv.length && pos.length < 2; k++) {
    if (argv[k].startsWith("--")) break;
    pos.push(argv[k]);
  }
  if (pos.length === 0) {
    await phaseDiagnose(null);
  } else if (pos.length === 2) {
    await phaseDiagnose({ method: pos[0], qid: pos[1] });
  } else {
    console.error(`--diagnose takes either 0 args (all failing cells) or exactly 2 (<method> <qid>)\n${USAGE}`);
    process.exit(2);
  }
} else if (hasFlag("--method")) {
  const method = getOpt("--method");
  if (method === null || method === undefined) {
    console.error(`--method requires a value (one of: ${METHOD_NAMES.join(", ")} / all)\n${USAGE}`);
    process.exit(2);
  }
  await phaseRun(method, parseLimit(getOpt("--limit")), hasFlag("--rerun"));
} else {
  console.error(USAGE);
  process.exit(2);
}