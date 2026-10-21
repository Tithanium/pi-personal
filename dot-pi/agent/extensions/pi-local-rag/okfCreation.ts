/**
 * okfCreation.ts — the NON-BLOCKING "okf-creation" writer.
 *
 * After a corpus research run with a substantive payload — an all-grep-full
 * run, or an `okf-agent` RELAY run whose payload is the grep-all-rag
 * researcher's answer relayed verbatim — a DETACHED child may enrich the OKF
 * knowledge bundle(s) under the tracked paths with GENUINELY-NEW findings
 * (delta-only capture — the child mission is inlined in buildOkfCreationTask
 * below). The feature is toggled by `/rag okf creation on|off`
 * (config.ragOkfCreation, default true) and BOTH call sites are
 * FIRE-AND-FORGET — the index.ts all-grep-full arm and the
 * subprocessOkf.ts RELAY arm:
 *
 *   - startDetachedOkfCreation is SYNCHRONOUS — zero `await` anywhere on the
 *     before_agent_start hook's path; the hook never injects anything of ours,
 *     never touches ctx.ui for it and never waits for it;
 *   - exactly ONE writer child may be in-flight (module-level `inFlight`
 *     latch); the child runs with a 240 000 ms hard timeout (NOT the
 *     ragSubagentHookTimeoutMs hook value — the writer is background work);
 *   - best-effort throttle via `okf-creation.jsonl` in getRagDir(): a ledger
 *     READ failure never throws — it silently DISABLES the throttles
 *     (best-effort: a broken ledger must not block the enrichment);
 *   - every ledger write is wrapped — the writer NEVER throws into the hook;
 *   - EVERY gate refusal (profile / floors / throttles / latch) is recorded
 *     in the ledger as an AUDIT row (`skip: true`, note `skipped: …`) so a
 *     session that produced NO writer run is explainable after the fact (a
 *     silent gate miss must never leave zero trace anywhere);
 *     audit rows are filtered out of every throttle read — they record
 *     history, they never block a later run;
 *   - RECURSION PROTECTION is inherited, not rebuilt: spawnRagSubagent always
 *     spawns the child with env PI_RAG_SUBAGENT=1, and index.ts registers the
 *     before_agent_start hook only when that env is unset (isSubagentProcess
 *     short-circuit + the `!process.env.PI_RAG_SUBAGENT` gate) — so the
 *     writer child itself can NEVER re-fire this hook and re-enter here.
 *
 * The child's final message is a short REPORT ONLY (or exactly `NO-OP`) — it
 * is written to the ledger and never injected anywhere.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getRagDir } from "./store.ts";
import { loadConfig } from "./config.ts";
import { resolveGrepModel } from "./subprocessGrep.ts";
import { ragEcho, ragQuiet } from "./ragTerminal.ts";
import { allocateRagTmpFile, spawnRagSubagent, type RagQueryAgent, type RagSubagentRun } from "./spawnRagSubagent.ts";

// ─── throttle constants ──────────────────────────────────────────────────────

/**
 * Profile WHITELIST — the profiles whose runs may launch the writer:
 *   - "all-grep-full" — the index.ts all-grep-full arm
 *     (researcher runs);
 *   - "okf-agent" — ONLY the subprocessOkf.ts RELAY arm (plan.kind !== "run",
 *     the fallback branch whose payload is the grep-all-rag researcher's answer
 *     relayed verbatim). The `okf-agent` WIKI funnel branch and `okf-wiki` never
 *     call startDetachedOkfCreation at all, and "okf-wiki" stays OUT of this
 *     set as a second line of defense (their payload reads FROM the bundles).
 */
export const OKF_CREATE_PROFILES: ReadonlySet<string> = new Set([
  "all-grep-full",
  "okf-agent",
]);

/** Minimum spacing between two writer runs (30 minutes), measured from the
 *  timestamp of the LAST ledger entry (best-effort — unreadable ledger = no
 *  throttle). */
export const OKF_CREATE_MIN_INTERVAL_MS = 30 * 60_000;

/** A payload hash already present in the ledger within this window (24 h) is
 *  never enriched again (best-effort, same ledger-read rule). */
export const OKF_CREATE_HASH_TTL_MS = 24 * 3600_000;

/** Minimum payload size worth enriching (bytes, UTF-8). */
export const OKF_CREATE_MIN_BYTES = 800;

/** Minimum number of `file:line` cites in the payload — total OCCURRENCES
 *  (`text.match`, global), NOT cite-bearing LINES: a dense markdown answer
 *  packs many `file.ext:line` cites into a single line, and every cite on that
 *  line must count toward the floor. */
export const OKF_CREATE_MIN_CITES = 5;

/** Child hard timeout — deliberately NOT ragSubagentHookTimeoutMs (the hook's
 *  900 000 ms blocking budget): the writer is background work. */
export const OKF_CREATE_TIMEOUT_MS = 240_000;

/** Silence watchdog for the writer child (a write/edit round can pause a
 *  while between stdout lines — more patient than the 45 s spawn default). */
export const OKF_CREATE_STALL_MS = 120_000;

/** Tools the writer child gets — read/find/ls/grep for the delta check plus
 *  write/edit for the capture. NO bash, no rag_*, no subagent. */
export const OKF_CREATE_TOOLS: string[] = ["read", "grep", "find", "ls", "write", "edit"];

/** Payloads up to this size are inlined VERBATIM (fenced) into the child task;
 *  larger ones are staged to a temp file and referenced by path — the Windows
 *  CreateProcess command line is 32 767 chars (the ENAMETOOLONG lesson the
 *  ab2 judge already documents). */
export const OKF_CREATE_INLINE_MAX_BYTES = 12_000;

/** The ledger file name inside getRagDir() (`$PI_RAG_DIR` aware — tests point
 *  the store at a temp dir). */
export const OKF_CREATE_LEDGER = "okf-creation.jsonl";

// ─── ledger (append-only JSONL, best-effort end to end) ──────────────────────

export interface OkfCreationLedgerEntry {
  ts: string;          // ISO timestamp
  profile: string;     // dispatch profile that triggered the run
  hash: string;        // sha256 of the search payload
  wallMs: number;      // child wall time (0 on the pre-spawn row)
  ok: boolean;
  tokensIn: number;
  tokensOut: number;
  note: string;          // "start" | "done" | "done NO-OP" | "skipped: …" | failure reason
  agentEnd?: boolean;  // completion rows only — child reached agent_end
  skip?: boolean;      // audit row (gate/latch refused) — NEVER a throttle row
}

/**
 * Append ONE row. NEVER throws — a broken store degrades to one stderr line
 * (the writer must never take the hook down with it).
 */
export function appendLedger(entry: {
  ok: boolean;
  note: string;
  profile?: string;
  hash?: string;
  wallMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  agentEnd?: boolean;
  /** Audit refusal (gate or latch) — filtered out of every throttle read. */
  skip?: boolean;
}): void {
  const row: OkfCreationLedgerEntry = {
    ts: new Date().toISOString(),
    profile: entry.profile ?? "",
    hash: entry.hash ?? "",
    wallMs: entry.wallMs ?? 0,
    ok: entry.ok,
    tokensIn: entry.tokensIn ?? 0,
    tokensOut: entry.tokensOut ?? 0,
    note: entry.note,
  };
  if (entry.agentEnd !== undefined) row.agentEnd = entry.agentEnd;
  if (entry.skip !== undefined) row.skip = entry.skip;
  try {
    appendFileSync(joinRagDir(OKF_CREATE_LEDGER), `${JSON.stringify(row)}\n`, "utf-8");
  } catch (err) {
    ragEcho(undefined, `[rag] okf-creation ledger append failed (${joinRagDir(OKF_CREATE_LEDGER)}): ${err instanceof Error ? err.message : String(err)}`, "error");
  }
}

function joinRagDir(name: string): string {
  const dir = getRagDir();
  return dir.endsWith("/") || dir.endsWith("\\") ? dir + name : `${dir}/${name}`;
}

/**
 * Read every ledger row. NEVER throws: a missing file is a normal absence
 * (empty), an UNREADABLE file also yields empty — which in
 * shouldRunOkfCreation means the throttles are simply SKIPPED (best-effort
 * throttling: a broken ledger must never block enrichment and never throw).
 * Malformed lines are skipped individually.
 * NOTE: audit rows (`skip: true`) are returned too — the CALLER (the gate)
 * filters them out of the throttle reads; `appendLedger` never filters.
 */
function readLedgerSafe(): OkfCreationLedgerEntry[] {
  try {
    const p = joinRagDir(OKF_CREATE_LEDGER);
    if (!existsSync(p)) return [];
    const text = readFileSync(p, "utf-8");
    const rows: OkfCreationLedgerEntry[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line) as OkfCreationLedgerEntry);
      } catch { /* malformed line — skip it, keep the rest */ }
    }
    return rows;
  } catch {
    return []; // READ ERROR → empty → both throttles ALLOW (best-effort)
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

// ─── the PURE gate ───────────────────────────────────────────────────────────

/** `file:line` cite detector, line-wise (diagnostics in the refusal `why`).
 *  Requires a dot-extension before the colon so `localhost:8080` never
 *  counts as a cite. Non-global = stateless `.test`. */
const CITE_RE = /[\w./\\-]+\.[A-Za-z0-9]+:\d+/;

/** Global twin of CITE_RE used to count cite OCCURRENCES (the floor). Kept
 *  separate so CITE_RE.test stays stateless (a /g regex carries `lastIndex`). */
const CITE_G_RE = /[\w./\\-]+\.[A-Za-z0-9]+:\d+/g;

/**
 * shouldRunOkfCreation — THE pure gate of the okf-creation writer. Pure with
 * respect to its arguments (the ledger read is best-effort by contract and is
 * wrapped: any error ⇒ throttles ALLOW). Checks, in order:
 *
 *   1. profile ∈ OKF_CREATE_PROFILES;
 *   2. the research run was ok;
 *   3. the payload is non-empty;
 *   4. the payload is ≥ OKF_CREATE_MIN_BYTES bytes (UTF-8);
 *   5. the payload carries ≥ OKF_CREATE_MIN_CITES `file:line` cites (counted
 *      as OCCURRENCES — a dense line holding six cites contributes six);
 *   6. the LAST ledger entry is older than OKF_CREATE_MIN_INTERVAL_MS;
 *   7. this payload's sha256 was not seen in the ledger within
 *      OKF_CREATE_HASH_TTL_MS.
 *
 * Returns `{run: true}` or `{run: false, why}` (why = the first failing
 * check, for one stderr line — visibility without UI).
 */
export function shouldRunOkfCreation(
  profile: string,
  ok: boolean,
  payload: string,
): { run: true } | { run: false; why: string } {
  if (!OKF_CREATE_PROFILES.has(profile)) {
    return { run: false, why: `profile "${profile}" not in the okf-creation whitelist (${[...OKF_CREATE_PROFILES].sort().join(", ")})` };
  }
  if (!ok) return { run: false, why: "research run not ok" };
  const text = payload ?? "";
  if (!text.trim()) return { run: false, why: "empty payload" };
  const bytes = Buffer.byteLength(text, "utf-8");
  if (bytes < OKF_CREATE_MIN_BYTES) {
    return { run: false, why: `payload ${bytes} B < ${OKF_CREATE_MIN_BYTES} B` };
  }
  const citeLines = text.split("\n").filter((line) => CITE_RE.test(line)).length;
  const cites = text.match(CITE_G_RE)?.length ?? 0;
  if (cites < OKF_CREATE_MIN_CITES) {
    return {
      run: false,
      why: `only ${cites} file:line cite(s) on ${citeLines} cite line(s) < ${OKF_CREATE_MIN_CITES}`,
    };
  }
  // Audit rows are EXCLUDED: a recorded refusal is history, not a writer run —
  // it must never start the 30 min min-interval clock nor satisfy the hash TTL.
  const rows = readLedgerSafe().filter((r) => !r.skip); // never throws — error ⇒ [] ⇒ throttles allowed
  if (rows.length) {
    const last = rows[rows.length - 1];
    const lastTs = Date.parse(String(last?.ts ?? ""));
    if (Number.isFinite(lastTs)) {
      const since = Date.now() - lastTs;
      if (since < OKF_CREATE_MIN_INTERVAL_MS) {
        return {
          run: false,
          why: `min-interval: last ledger entry ${Math.round(since / 1000)}s ago < ${OKF_CREATE_MIN_INTERVAL_MS / 1000}s`,
        };
      }
    }
    const hash = sha256Hex(text);
    const seen = rows.some((r) => {
      const ts = Date.parse(String(r?.ts ?? ""));
      return r?.hash === hash && Number.isFinite(ts) && ts >= Date.now() - OKF_CREATE_HASH_TTL_MS;
    });
    if (seen) return { run: false, why: "payload hash seen in the ledger within the 24h TTL" };
  }
  return { run: true };
}

// ─── the CHILD TASK (everything inlined — the spawn runs with --no-skills /
//     --no-context-files, so no skill file is visible to the writer child) ────

/** Heredoc lookalikes in payload/prompt lines get a zero-width space appended
 *  (the fenceOkfPrompt trick of subprocessOkf.ts): the fences stay exact, a
 *  lookalike line can no longer terminate them. */
const TASK_FENCES = ["<<<SEARCH PAYLOAD", "SEARCH PAYLOAD", "<<<PROMPT", "PROMPT", ">>>"];
function fenceVerbatim(text: string): string {
  return text
    .split("\n")
    .map((line) => (TASK_FENCES.includes(line.trim()) ? line + "\u200B" : line))
    .join("\n");
}

/**
 * buildOkfCreationTask — the writer child's WHOLE operating contract. Inline
 * everything: fenced verbatim SEARCH PAYLOAD (or its staged temp file for
 * payloads over OKF_CREATE_INLINE_MAX_BYTES — argv limit), the original user
 * prompt, the tracked paths, and the delta-only mission (steps 1–8 below,
 * including the NO-OP edge and the final report line).
 */
export function buildOkfCreationTask(opts: {
  payload: string;
  prompt: string;
  trackedPaths: readonly string[];
  payloadFile?: string;
}): string {
  const payloadBlock = opts.payloadFile
    ? [
        "SEARCH PAYLOAD (too large to inline — staged VERBATIM in this file, read it FIRST):",
        opts.payloadFile,
        "Treat that file's EXACT contents as the fenced search payload described below.",
      ].join("\n")
    : [
        "SEARCH PAYLOAD (verbatim — the findings of the run that just finished):",
        "<<<SEARCH PAYLOAD",
        fenceVerbatim(opts.payload),
        "SEARCH PAYLOAD",
        ">>>",
      ].join("\n");

  const tracked = opts.trackedPaths.length
    ? opts.trackedPaths.map((p) => `- ${p}`).join("\n")
    : "- (none — no tracked path ⇒ no bundle ⇒ take the NO-OP edge)";

  return [
    "MISSION — OKF-CREATION: delta-only enrichment of the OKF bundle(s)",
    "",
    "You are the OKF-CREATION writer child of pi-local-rag (author tag `pi-local-rag okf-creation`).",
    "A corpus research run just finished — the grep-and-expand G researcher, or the relayed grep-all-rag one — you capture ONLY genuinely-new findings from",
    "its search payload into the OKF knowledge bundle(s) below. Your FINAL MESSAGE is a short report",
    "(rule 8) handed to a ledger — it is NOT injected anywhere, never echo the payload.",
    "",
    payloadBlock,
    "",
    "ORIGINAL USER PROMPT (verbatim):",
    "<<<PROMPT",
    fenceVerbatim(opts.prompt),
    "PROMPT",
    ">>>",
    "",
    "TRACKED PATHS (absolute — bundle discovery scope):",
    tracked,
    "",
    "BUNDLES = every `<trackedPath>/okf` directory that exists (skip missing paths).",
    "",
    "METHOD (strict order)",
    "1. Read `index.md` of EVERY discovered bundle FIRST — it is the concept map of that bundle.",
    "2. FRONTMATTER: your sketch for a new concept file is `id`, `title`, `description` plus",
    "   `generated: { by: \"pi-local-rag okf-creation\", at: <ISO 8601 now> }` — BUT before writing you",
    "   MUST read TWO existing concept files of the TARGET bundle and mirror their EXACT frontmatter",
    "   shape instead (field set, nesting, style): bundle-local authenticity wins over the sketch,",
    "   keeping the `generated` authorship block in whatever shape those sample files use.",
    "3. DELTA FILTER — keep ONLY facts the bundle does NOT already capture and that are not derivable",
    "   from its existing concepts: code behaviors, gotchas, constraints, verbatim quotes the bundle",
    "   lacks — each with a `file:line` cite carried over from the SEARCH PAYLOAD (or from a file you",
    "   actually read under the tracked paths). SKIP anything already present: re-read the target",
    "   concept file IMMEDIATELY before writing and if the fact is already there, touch nothing",
    "   (state-hash discipline).",
    "4. For each new fact cluster create ONE new concept file under the bundle's concepts directory,",
    "   or extend the ONE existing concept file that owns the topic (append a section — never rewrite",
    "   unrelated parts). One file per topic, never a dump of everything into one file.",
    "5. If the bundle has a `log.md`, append exactly ONE line to it (append-only):",
    "   `- <YYYY-MM-DD> — okf-creation: created|extended <n> file(s) — <short topic>`.",
    "6. `index.md` may be edited ONLY to add the link line for a concept you created (every existing",
    "   line stays byte-identical). NEVER touch any other file: no sources outside the bundle, no",
    "   other bundles, no config, no scripts, no repo files outside `<trackedPath>/okf`.",
    "7. NOTHING genuinely new ⇒ your FINAL MESSAGE is EXACTLY `NO-OP` (and you wrote nothing anywhere).",
    "8. Otherwise the FINAL MESSAGE is ONE short line of the form `created|extended <n> … files`",
    "   (e.g. `created 2 concept files, extended 1, logged 1`) — the report only, no prose.",
    "",
    "TOOLS: read / grep / find / ls / write / edit only (no bash, no rag_* tools, no web). Ground every",
    "claim in what you actually read — never invent a cite or a path.",
  ].join("\n");
}

// ─── the fire-and-forget launcher ────────────────────────────────────────────

/** Module-level latch: ONE writer child in-flight at most (refuses while true,
 *  released in the detached promise's finally — never by the hook). */
let inFlight = false;

/** Exposed for tests/source pins only — the latch is never set from outside. */
export function okfCreationInFlight(): boolean {
  return inFlight;
}

/**
 * startDetachedOkfCreation — SYNCHRONOUS entry with TWO call sites, identical
 * contract: the index.ts all-grep-full arm after runSubprocessGrep, and the
 * subprocessOkf.ts `okf-agent` RELAY arm after runVisibleSubagent (the
 * grep-all-rag fallback). Contract:
 *
 *   - consults shouldRunOkfCreation; on `{run:false}` returns immediately
 *     (no UI, nothing spawned) AFTER appending an AUDIT-only ledger row
 *     (`skip: true`, note `skipped: <why>` — filtered out of every throttle
 *     read, so the refusal is traceable without blocking a later run);
 *   - refuses while a previous writer child is in flight (latch);
 *   - appends the `start` ledger row BEFORE spawning, the completion row
 *     AFTER the child ends (ok/tokens/agentEnd), both into
 *     `okf-creation.jsonl` in getRagDir();
 *   - the spawn runs in a detached `void (async …)().catch(…).finally(…)` —
 *     this function returns before any of it executes: zero `await` on the
 *     hook's path, zero thrown error ever reaches the hook (every failure
 *     lands in the ledger through the `.catch`).
 *
 * `ok` is optional and defaults to true (payload presence then decides);
 * the hook passes run.ok verbatim. The writer child inherits env
 * PI_RAG_SUBAGENT=1 from spawnRagSubagent — that is the recursion guard: this
 * hook is never registered inside the child, so no re-entry is possible.
 */
export function startDetachedOkfCreation(opts: {
  prompt: string;
  payload: string;
  trackedPaths: string[];
  profile: string;
  ctx: ExtensionContext;
  /** The research run's ok flag (defaults true when omitted). */
  ok?: boolean;
  /** Child timeout (defaults OKF_CREATE_TIMEOUT_MS = 240 000 ms). */
  timeoutMs?: number;
}): void {
  // Pure gate first — wrapped: even an unexpected throw here must degrade to
  // a skip, never propagate into the hook.
  let verdict: { run: true } | { run: false; why: string };
  try {
    verdict = shouldRunOkfCreation(opts.profile, opts.ok ?? true, opts.payload);
  } catch (err) {
    ragEcho(opts.ctx, `[rag] okf-creation gate failed — skipping: ${err instanceof Error ? err.message : String(err)}`, "error");
    return;
  }
  if (!verdict.run) {
    // AUDIT row FIRST (best-effort, never throws): a session whose writer
    // never ran must be explainable from the ledger alone — every gate
    // refusal leaves its `skipped:` row.
    appendLedger({
      ok: false,
      note: `skipped: ${verdict.why}`,
      profile: opts.profile,
      hash: sha256Hex(opts.payload ?? ""),
      skip: true,
    });
    // TUI: SILENT (ragQuiet) — the footer already carries the hook outcome
    // (ragFooter — "nothing injected … escaped"). The ledger row above
    // is the durable trace.
    ragQuiet(opts.ctx, `[rag] okf-creation skipped: ${verdict.why}`);
    return;
  }
  if (inFlight) {
    appendLedger({
      ok: false,
      note: "skipped: previous writer child still in flight",
      profile: opts.profile,
      hash: sha256Hex(opts.payload ?? ""),
      skip: true,
    });
    ragQuiet(opts.ctx, `[rag] okf-creation skipped: previous writer child still in flight`);
    return;
  }
  inFlight = true;

  const profile = opts.profile;
  const hash = sha256Hex(opts.payload);
  const timeoutMs = opts.timeoutMs ?? OKF_CREATE_TIMEOUT_MS;
  const prompt = opts.prompt;
  const payload = opts.payload;
  const trackedPaths = opts.trackedPaths;
  const ctx = opts.ctx;
  const t0 = Date.now();

  // BEFORE spawn (synchronous, best-effort by construction).
  appendLedger({ ok: true, note: "start", profile, hash });

  // ── FIRE-AND-FORGET ── no `await` anywhere above this line: the hook gets
  // control back immediately; the promise lives on in the extension process.
  void (async () => {
    const model = resolveGrepModel({ ctx, ragModel: loadConfig().ragModel });
    let payloadFile: string | undefined;
    let taskBody: string;
    if (Buffer.byteLength(payload, "utf-8") > OKF_CREATE_INLINE_MAX_BYTES) {
      // Huge payload (the all-grep-full uncapped variant): stage VERBATIM in a
      // temp file — the Windows command line caps argv at 32 767 chars.
      payloadFile = allocateRagTmpFile();
      writeFileSync(payloadFile, payload, "utf-8");
      taskBody = buildOkfCreationTask({ payload, prompt, trackedPaths, payloadFile });
    } else {
      taskBody = buildOkfCreationTask({ payload, prompt, trackedPaths });
    }
    const agent: RagQueryAgent = {
      systemPrompt: "",       // everything lives in taskBody (no skill/context files in this spawn)
      tools: OKF_CREATE_TOOLS,
      model,
      thinkingLevel: "off",
      filePath: "",
    };
    const run: RagSubagentRun = await spawnRagSubagent({
      prompt,
      tmpPath: allocateRagTmpFile(),
      timeoutMs,
      stallMs: OKF_CREATE_STALL_MS,
      agent,
      taskBody,
    });
    // AFTER completion (synchronous append, still no await on the hook path).
    appendLedger({
      profile,
      hash,
      wallMs: run.wallMs,
      ok: run.ok,
      tokensIn: run.tokensIn,
      tokensOut: run.tokensOut,
      note: run.ok
        ? run.finalText.trim().startsWith("NO-OP")
          ? "done NO-OP"
          : "done"
        : `child failed${run.timedOut ? ` (timeout after ${timeoutMs} ms)` : ""}${run.errorMessage ? `: ${run.errorMessage}` : ""}`,
      agentEnd: run.agentEnd,
    });
  })().catch((e) => appendLedger({ ok: false, note: String(e), profile, hash, wallMs: Date.now() - t0 }))
    .finally(() => { inFlight = false; });
}