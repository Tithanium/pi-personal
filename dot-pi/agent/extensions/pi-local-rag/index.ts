/**
 * pi-local-rag — Hybrid RAG Pipeline (BM25 + Vector + Auto-injection)
 *
 * Index local files → chunk → embed → store → retrieve → inject into LLM context.
 * Uses Transformers.js (ONNX) for local embeddings — zero cloud dependency.
 *
 * Storage is global: the store always lives at `~/.pi/rag/` (override with
 * `$PI_RAG_DIR`). No per-cwd or project-local stores are ever created.
 *
 * Index builds are build-aside + atomic-swap (see build.ts): a new database is
 * written to a secondary file whose name does not exist yet
 * (`rag.db.build-<ts>-<rand>`); when the build succeeds the live `rag.db`
 * reference file is moved aside, the new file is renamed over it, and the old
 * reference file is deleted. The live index is therefore never half-built.
 * When the index goes stale (24h), the auto-refresh runs this build in the
 * BACKGROUND so the harness is never idle while it runs (before_agent_start
 * only detects staleness — it never waits on the build).
 *
 * /rag index <path>     → index + embed a file or directory
 * /rag search <query>   → hybrid search (BM25 + vector)
 * /rag find <glob>      → list indexed files matching a glob
 * /rag status           → show index stats
 * /rag rebuild          → re-embed all tracked files (forced re-embed)
 * /rag refresh          → incremental refresh (only new/changed files)
 * /rag clear            → clear index
 * /rag exclude <pat>    → add gitignore-style pattern (use -<pat> to remove; omit arg to list)
 * /rag on|off           → toggle auto-injection
 * /rag model [assign]   → get/set the grep & expand (G) child model (bare = POP the model list; 'session' clears)
 * /rag effort [level]   → pick/set the grep & expand (G) child thinking level (bare = POP the child model's levels)
 * (numbers = ab2 uncapped blind-judge bench (10 q, 2026-10-18); re-run `node tests/ab2/score-methods.mjs --report` to refresh)
 * /rag subagent [name]  → get/set the persistent subagent profile (okf-wiki|okf-agent|all-grep-full|grep-vector) - bench 10q: okf-wiki 78%/1.7m/65k, okf-agent 78%/99%, 1.7m/4.1m, 65k/120k, all-grep-full 99%/4.1m/120k, grep-vector 88%/2.6m/98k
 * /rag okf creation [on|off] → toggle the non-blocking okf-creation writer child (delta-only OKF bundle enrichment after G runs; default on)
 * /rag ext list         → list active file extensions
 * /rag ext add <.ext>   → add an extra extension (e.g. .cs, .tex)
 * /rag ext remove <.ext>→ remove an extension from the active set
 * /rag ext reset        → restore default extensions
 * /rag help             → show all /rag commands
 *
 * Tools: rag_index, rag_query, rag_status
 *
 * Implementation is split across:
 *   constants.ts     — shared constants, file ext sets, size limits
 *   store.ts         — RAG_DIR / LEGACY_DIR / file paths / ensureDir + legacy migration
 *   config.ts        — RagConfig type, loadConfig / saveConfig, ext helpers
 *   index-store.ts   — Chunk / IndexMeta types, loadIndex / saveIndex (JSON)
 *   chunking.ts      — sha256, chunkText, collectFiles, extractText (txt/pdf/docx/html)
 *   embed.ts         — getEmbedder, embed, embedBatch (ONNX via @xenova/transformers)
 *   search.ts        — cosineSimilarity, normalize, hybridSearch
 *   indexing.ts      — indexFiles (parallel Phase 1 read, sequential Phase 2 embed)
 *   index.ts         — extension entry point (this file) + re-exports
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, isAbsolute, extname, basename, relative, join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ignore from "ignore";

import { RST, B, D, GREEN, CYAN } from "./constants.ts";
import { RAG_STATUS_KEY, RAG_BUILD_STATUS_KEY, buildRagStatusText } from "./ragFooter.ts";
import { getRagDir, GLOBAL_RAG_DIR, configFile } from "./store.ts";
import { loadConfig, saveConfig, normalizeExt, resolveExtensions, RAG_PROFILES, DEFAULT_RAG_PROFILE, normalizeRagProfile, resolveProfileChoice, buildProfileStatusRow, buildOkfCreationStatusRow, resolveOkfCreationChoice, effectiveFrom, buildSubprocessStatusTag, subprocessDisplayName, type RagConfig } from "./config.ts";
import { openDb, loadIndex, getIndexStats } from "./db.ts";
import { collectFiles, collectFromTrackedAsync, isExcludedByConfig, fileHashAsync, normalizePath } from "./chunking.ts";
import { hybridSearch } from "./search.ts";
import { isIndexStale } from "./indexing.ts";
import { isRagSubagentProcess, buildRagInjectionText } from "./spawnRagSubagent.ts";
import {
  runSubprocessGrep, resolveReasoning, reasoningContext, effortContext,
  availableModelRefs, resolveGrepModelDetail, resolveModelAssignment, modelSourceText,
  registryUnavailable, buildModelCompletionItems, buildGrepModelStatusRow, RAG_HELP_EFFORT_FOOTER,
  buildModelSelectOptions, parseModelPick, buildEffortSelectOptions,
  buildEffortSelectTitle, shouldPinModelPick, noModelMatchLine,
  matchModelReference,
} from "./subprocessGrep.ts";
import { runSubprocessOkfOnly } from "./subprocessOkf.ts";
import { startDetachedOkfCreation } from "./okfCreation.ts";
import { registerSubagentFrameRenderer, appendSubagentFrame } from "./subagentFrame.ts";
import { runSmokeSubagent } from "./subprocessSmoke.ts";
import {
  buildAndSwapIndex, withBuildLock, isBuildActive, buildKind, cleanupOrphanedSecondaries,
} from "./build.ts";
import { structuralRegion, STRUCTURAL_BLOCK_CAP } from "./structural.ts";
import { noteRagTerminal, ragEcho, ragQuiet, ragTuiActive } from "./ragTerminal.ts";

// Re-export the public surface so existing consumers of `pi-local-rag` keep
// working (tests, downstream code that imports from the package root).
export { DEFAULT_TEXT_EXTS } from "./constants.ts";
export { getRagDir, GLOBAL_RAG_DIR, LEGACY_DIR } from "./store.ts";
export type { RagConfig } from "./config.ts";
export { loadConfig, saveConfig, defaultConfig, normalizeExt, resolveExtensions } from "./config.ts";
export type { Chunk, IndexMeta, IndexStats } from "./db.ts";
export { openDb, getDb, loadIndex, saveIndex, getIndexStats, initSchema, float32ToBuffer } from "./db.ts";
export {
  sha256, chunkText, collectFiles, collectFilesAsync, collectFromTracked, collectFromTrackedAsync,
  isExcludedByConfig, extractText, getOcrTooling, isSparsePdfText,
} from "./chunking.ts";
export { embed, embedBatch } from "./embed.ts";
export type { ScoredChunk } from "./search.ts";
export { cosineSimilarity, normalize, hybridSearch } from "./search.ts";
export { isIndexStale, indexFiles } from "./indexing.ts";
export type { ProgressCallbacks } from "./indexing.ts";
export {
  buildAndSwapIndex, withBuildLock, isBuildActive, buildKind, cleanupOrphanedSecondaries,
  SECONDARY_PREFIX, freshSecondaryPath, removeSecondary,
} from "./build.ts";
export type { BuildOptions, BuildResult } from "./build.ts";

// Correct embedded-vector count. loadIndex() does not load vectors into chunk
// objects, so `chunks.filter(c => c.vector)` is always 0. Count the vec0 table
// directly (the same source getIndexStats uses) for an accurate number.
function countEmbeddedVectors(): number {
  const db = openDb();
  try {
    return getIndexStats(db).embeddedCount;
  } finally {
    db.close();
  }
}

// ─── Extension ────────────────────────────────────────────────────────────────

// ─── PDF→TXT pre-indexing hook ──────────────────────────────────────────────
// Resolve the pdf2text.py script from the sibling convert-pdf extension.
const _EXT_DIR = fileURLToPath(new URL(".", import.meta.url));
const _PDF2TEXT = resolve(_EXT_DIR, "..", "convert-pdf", "pdf2text.py");

/**
 * Run pdf2text.py on the target folder to convert all PDFs to TXT before
 * indexing.  The script skips existing non-empty .txt files by default, so
 * repeated runs are cheap.  Failures are non-fatal — we log and continue.
 */
function runPdfToTxt(absPath: string, notify?: (msg: string, level?: string) => void): void {
  if (!existsSync(_PDF2TEXT)) {
    notify?.(`[rag] pdf2text.py not found at ${_PDF2TEXT} — skipping PDF conversion`, "warning");
    return;
  }
  notify?.(`[rag] Converting PDFs to TXT in ${absPath} …`, "info");
  const r = spawnSync("python", [_PDF2TEXT, absPath], {
    encoding: "utf-8",
    timeout: 600_000, // 10 min cap
    windowsHide: true,
  });
  const lastLine = (r.stdout || r.stderr || "").trim().split("\n").pop() || "";
  if (r.status === 0) {
    notify?.(`[rag] PDF conversion done — ${lastLine}`, "info");
  } else if (r.status === null) {
    notify?.(`[rag] PDF conversion timed out or was killed`, "warning");
  } else {
    notify?.(`[rag] PDF conversion exited with code ${r.status} — ${lastLine}`, "warning");
  }
}

export default function (pi: ExtensionAPI) {
  // `getArgumentCompletions` receives ONLY the argument text — pi's
  // RegisteredCommand type passes NO ctx (`dist/core/extensions/types.d.ts`
  // `getArgumentCompletions?: (argumentPrefix: string) => …`). Capture the
  // live session ExtensionContext (same file:225 `modelRegistry: ModelRegistry`)
  // so `/rag model ` completions can enumerate the SAME registry /model uses.
  let completionCtx: ExtensionContext | undefined;
  pi.on("session_start", (_event, ctx) => { completionCtx = ctx; });

  // Classical-subagent RESULT frames (display-only entries, Ctrl+O + wrap —
  // see subagentFrame.ts). Registered for every process; frames are only
  // appended by the main session's hook runner.
  registerSubagentFrameRenderer(pi);
  // Tool/hook gating (net effect of the pipeline design):
  //   child (env PI_RAG_SUBAGENT=1) → sees ONLY the retrieval tools, never the hook
  //   main session (env unset)      → sees rag_index + the hook, zero retrieval tools
  const isSubagentProcess = isRagSubagentProcess();

  // Remove secondary DB files orphaned by a build whose process died before
  // (or during) the final swap. The live reference file is only ever touched
  // by the swap itself, so orphans can never corrupt the index — litter only.
  try {
    cleanupOrphanedSecondaries(getRagDir());
  } catch { /* best effort */ }

  if (!isSubagentProcess) {
    // Throttle stale-index checks to once per hour so we don't repeatedly stat
    // the filesystem on every agent turn (matches the upstream fork's
    // lastStaleCheckMs pattern from kallewoof@849e485).
    let lastStaleCheckMs = 0;
    const STALE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

    // ── before_agent_start hook (MAIN SESSION ONLY) ──
    // The RAG subprocess dispatch runs only when ALL of these hold:
    //   (a) config.ragEnabled === true (the /rag on|off master switch) AND
    //       config.ragSubagentHookBlocking === true (the dispatch gate — off
    //       = nothing injected, only the stale-index detection runs);
    //   (b) env PI_RAG_SUBAGENT unset — double guard against recursion (the
    //       hook is not even registered in a child process; this is depth).
    //   (c) a genuine USER prompt: event.messageType === "user".
    //       (SDK: before_agent_start fires once per RUN start — from a user
    //       message, or an idle custom message with triggerTurn. Tool-result
    //       continuation turns never fire it; "custom" runs are skipped.)
    pi.on("before_agent_start", async (event, ctx) => {
      completionCtx = ctx; // keep the completion ctx fresh (used by /rag model autocomplete)
      noteRagTerminal(ctx); // route mode/notify for EVERY raw-write guard below (ragTerminal.ts)
      const config = loadConfig();
      // ONE guarded footer writer for every hook outcome
      // below: a footer UI failure must never break the turn.
      const setStatusSafe = (text: string | undefined): void => { try { ctx.ui.setStatus(RAG_STATUS_KEY, text); } catch { /* footer must never break a turn */ } };
      const prompt = event.messageType === "user" ? event.prompt : undefined;
      if (!prompt) return; // not a genuine user prompt — never trigger on these

      // ── MASTER SWITCH: ragEnabled gates ALL auto-injection ──
      // /rag off → ragEnabled=false → skip BOTH the subprocess dispatch below
      // AND the stale-index detection at the end of this hook.
      // ragEnabled defaults to true in config.ts. The footer status below
      // ALWAYS carries the state; the stderr line is PRINT-MODE ONLY (stderr =
      // non-TUI fallback).
      if (!config.ragEnabled) {
        setStatusSafe("RAG — auto-injection off"); // disabled-branch footer line (source-pinned)
        if (ctx.mode === "print") process.stderr.write(`\r\x1b[2Krag hook: injection disabled (ragEnabled=false)\n`);
        return;
      }

      // ── PROFILE → effective dispatch (computed BEFORE the blocking gate;
      // the Okf family = okf-wiki / okf-agent — see config.ts
      // OKF_VARIANT_PROFILES) ──
      // Precedence (documented): any profile in OKF_VARIANT_PROFILES WINS
      // over the ragSubprocess config and runs the Okf-family child
      // (subprocessOkf.ts — the profile selects the variant prompt/tools/cap)
      // — strict bundle-only, NO fallthrough to the all-grep agent or any
      // other resource. Every other profile (all-grep-full, grep-vector)
      // dispatches to the all-grep agent under whatever ragSubprocess holds
      // (default "G" — the grep & expand researcher; the stored token "d" is
      // an accepted alias of "G");
      // effectiveFrom() is the SHARED reader the /rag status
      // row renders too (config.ts), so the widget never claims a different
      // subprocess than this hook would spawn.
      const dispatch = effectiveFrom(config);
      if (dispatch.fellBack) {
        ragEcho(ctx, `[rag] stored ragProfile "${config.ragProfile}" invalid — using "${dispatch.profile}"`, "warning");
      }
      // Back-compat note: a stored legacy A/B/C/EF
      // value is normalized to "G" by normalizeRagSubprocess (config.ts) —
      // exactly ONE stderr note here (the stored token "d" is a SILENT
      // accepted alias of "G" — no note), the dispatch below never sees a
      // raw stored value.
      if (dispatch.subFellBack) {
        ragEcho(ctx, `[rag] stored ragSubprocess "${dispatch.subStored}" invalid — using "${dispatch.sub}"`, "warning");
      }
      // The Okf family must never be SILENTLY false: with
      // the blocking gate off, the dispatch block below cannot run, so the void
      // edge must be announced (NO other resource could answer either way while
      // the gate is off).
      // Log one line and take the void edge: return with NOTHING injected.
      // Reason is profile-DYNAMIC (2026-10-17): for okf-only the rendered
      // string is byte-identical to the old literal, for okf-wiki/okf-inline/okf-agent
      // the footer can no longer claim the wrong option.
      if (dispatch.effective === "Okf" && config.ragSubagentHookBlocking !== true) {
        setStatusSafe(buildRagStatusText({ kind: "inactive", reason: `${dispatch.profile} profile inactive (ragSubagentHookBlocking=false) — nothing injected` }));
        return;
      }

      // With the blocking gate off and a NON-Okf
      // profile (the Okf profile has already taken its no-injection edge
      // above), the DEFAULT config (ragSubagentHookBlocking=false, a non-Okf
      // profile) reached NO footer write at all → stale/wrong footer and an
      // invisible "does not inject". Announce the outcome under the reserved
      // "rag" key here. Control is NOT interrupted: it falls through to the
      // stale-index detection below (only staleness runs, the gate stays
      // skipped, the hook completes as before).
      if (config.ragSubagentHookBlocking !== true) {
        setStatusSafe(buildRagStatusText({ kind: "inactive", reason: "auto-injection gate off (ragSubagentHookBlocking=false) — nothing injected" }));
      }

      // ── RAG subprocess dispatch (OPT-IN, via ragSubagentHookBlocking) ──
      // The subprocess dispatch is OPT-IN: it only runs when
      // ragSubagentHookBlocking === true. By default (false) this block is
      // skipped, NOTHING is injected and only the stale-index detection at
      // the end of this hook runs (there is no inline auto-injection path).
      // When enabled, on timeout / failure
      // / empty output it injects NOTHING and logs (hard cap:
      // ragSubagentHookTimeoutMs); the code inside remains reachable. (The
      // okf-only exclusion above this block owns ITS edge separately.)
      if (config.ragSubagentHookBlocking === true && !process.env.PI_RAG_SUBAGENT) {
        let subagentInj: { message: { customType: string; content: string; display: boolean } } | undefined;
        // Dispatch to the configured injection subprocess. Every arm shares
        // the SAME injection contract: <rag-context> wrapper, display:
        // false, a run.ok success gate, empty → inject nothing, and a hard
        // overall timeout (ragSubagentHookTimeoutMs). Live dispatch surface:
        // G (production — the all-grep agent, the grep & expand process),
        // S (smoke), Okf (the Okf family): stored legacy values normalize to
        // G — normalizeRagSubprocess in config.ts (the stored token "d" is a
        // silent accepted alias of G).
        // sub/effective both come from the shared effectiveFrom() read above
        // (ONE source with the /rag status row; the "G" default lives in
        // normalizeRagSubprocess).
        const effective = dispatch.effective;
        const sub = effective;
        // Footer label: PROCESS NAME for G ("grep & expand"), Okf/S as-is.
        const runLabel = subprocessDisplayName(effective);
        try {
          // Definite-assignment assertion: profile resolution + the
          // normalizeRagSubprocess back-compat map restrict every reachable
          // dispatch to Okf/G/S below (stored legacy codes normalize to G),
          // so `run` IS assigned on every reachable path. Even a
          // hypothetical miss would throw inside this try → caught, logged as
          // FAILED, void edge — never a session crash.
          let run!: {
            ok: boolean; timedOut: boolean; content: string | null;
            wallMs: number; tokensIn: number; tokensOut: number; note?: string;
          };
          if (effective === "Okf") {
            // OKF-ONLY profile — the strict knowledge-bundle child: the PARENT
            // only discovers the okf/ bundles under trackedPaths, picks the
            // dominant (optionally secondary) bundle by DETERMINISTIC
            // affinity and hands the whole funnel to the CHILD (the child
            // does the reading); payload = its final message with the
            // freshness header as line 1. No bundle / nothing topically
            // relevant → degraded { ok: false } WITHOUT spawning — the
            // UNRELATED edge, nothing injected (subprocessOkf.ts D3).
            const r = await runSubprocessOkfOnly({
              prompt,
              ctx,
              // Injection option: the profile that landed here (okf-wiki /
              // okf-agent — config.ts OKF_VARIANT_PROFILES)
              // picks the per-variant prompt/tools/cap inside subprocessOkf.
              variant: dispatch.profile,
              trackedPaths: config.trackedPaths,
              timeoutMs: config.ragSubagentHookTimeoutMs,
              thinkingLevel: config.ragThinkingLevel,
              ragModel: config.ragModel,
              appendFrame: (frame) => appendSubagentFrame(pi, frame),
            });
            run = {
              ok: r.ok,
              timedOut: false,
              content: r.content,
              wallMs: r.wallMs,
              tokensIn: r.tokensIn,
              tokensOut: r.tokensOut,
              note: r.note,
            };
          } else if (sub === "G") {
            // PRODUCTION all-grep arm: the grep & expand researcher —
            // G finds with grep, then reads to expand the context it found.
            // Visible classical-subagent panel + escape gate included (shared
            // runner in subprocessSmoke.ts); its final message IS the injection
            // payload, "UNRELATED" = the empty-payload edge.
            // thinking level: config.ragThinkingLevel (`/rag effort [level]`,
            // default "high") — absent/null config values fall back to
            // GREP_THINKING_LEVEL inside runSubprocessGrep. Model order is handled
            // there too (opts.model > ragModel if valid > ctx.model > GREP_MODEL;
            // an unavailable stored ragModel logs one stderr line and falls
            // back to the session model — resolveGrepModel).
            const r = await runSubprocessGrep({
              prompt,
              ctx,
              // dispatch.profile reaches the G child so the all-grep-full
              // REFERENCE profile can lift the payload cap (subprocessGrep.ts
              // variant); an unknown/legacy variant falls back to the classic branch → byte-identical.
              variant: dispatch.profile,
              trackedPaths: config.trackedPaths,
              timeoutMs: config.ragSubagentHookTimeoutMs,
              thinkingLevel: config.ragThinkingLevel,
              ragModel: config.ragModel,
              appendFrame: (frame) => appendSubagentFrame(pi, frame),
            });
            run = {
              ok: r.ok,
              timedOut: false,
              content: r.content,
              wallMs: r.wallMs,
              tokensIn: r.tokensIn,
              tokensOut: r.tokensOut,
              note: r.note,
            };
            // ── NON-BLOCKING okf-creation enrichment (fire-and-forget) ──
            // STORAGE INVARIANT — every all-grep run IS followed by the
            // detached `okf-creation` writer child: AFTER the run returns,
            // fire-and-forget (NEVER awaited, NOTHING injected, NO ctx.ui
            // work from it), the child stores the newly identified knowledge
            // (delta-only) into the okf/ bundles. Gated by `/rag okf creation
            // on|off` (config.ragOkfCreation !== false, checked BEFORE the
            // call), the payload gates (>= 800 B, >= 5 file:line cites), the
            // 30-min interval and 24-h hash-ledger throttles and the
            // single-child latch (okfCreation.ts module latch, its own timeout
            // = 240 000 ms). TWO call sites: THIS index.ts G arm and the
            // subprocessOkf.ts `okf-agent` RELAY arm (grep-all-rag answer).
            // startDetachedOkfCreation returns synchronously; the detached
            // promise outlives this hook — the extension process keeps it
            // alive after the hook returns. Recursion
            // protection is inherited: the child spawns with env
            // PI_RAG_SUBAGENT=1 (spawnRagSubagent), so this hook is never
            // registered inside it and the writer can never re-enter this
            // path. The try/catch guarantees a writer failure never reaches
            // the hook (no await anywhere in this block).
            if (config.ragOkfCreation !== false) {
              try {
                startDetachedOkfCreation({
                  prompt,
                  payload: run.content ?? "",
                  trackedPaths: config.trackedPaths,
                  profile: dispatch.profile,
                  ctx,
                  ok: run.ok,
                });
              } catch (err) {
                ragEcho(ctx, `[rag] okf-creation dispatch failed: ${err instanceof Error ? err.message : String(err)}`, "error");
              }
            }
          } else if (sub === "S") {
            // SMOKE (the in-service validation gate): the classical-subagent
            // validation path — live subagent panel in the harness +
            // escape-cancels-subagent-only semantics (subprocessSmoke.ts).
            const r = await runSmokeSubagent({
              prompt,
              ctx,
              timeoutMs: Math.min(config.ragSubagentHookTimeoutMs, 30_000),
              appendFrame: (frame) => appendSubagentFrame(pi, frame),
            });
            run = {
              ok: r.ok,
              timedOut: false,
              content: r.content,
              wallMs: r.wallMs,
              tokensIn: r.tokensIn,
              tokensOut: r.tokensOut,
              note: r.note,
            };
          }
          // Gate injection on a CLEAN run + non-empty content (buildRagInjectionText
          // returns undefined for null/empty → inject nothing).
          const injectionText = run.ok ? buildRagInjectionText(run.content, run.wallMs) : undefined;
          if (injectionText) {
            // display:false — the visible artifact of a run is the
            // classical-subagent FRAME entry (expandable/wrappable, appended by
            // the runner); the <rag-context> message itself is only delivered
            // to the MODEL, not echoed raw into the transcript.
            subagentInj = { message: { customType: "rag", content: injectionText, display: false } };
            setStatusSafe(buildRagStatusText({ kind: "injected", label: runLabel, ms: run.wallMs, tokensIn: run.tokensIn, tokensOut: run.tokensOut }));
          } else {
            const why = run.timedOut
              ? `timeout after ${config.ragSubagentHookTimeoutMs} ms`
              : run.note
                ? run.note
                : (run.ok ? "empty payload (nothing to inject)" : "run not ok");
            setStatusSafe(buildRagStatusText({ kind: "nothing", label: runLabel, ms: run.wallMs, why }));
          }
        } catch (err) {
          // Never block / never crash the session — log and move on.
          const msg = err instanceof Error ? err.message : String(err);
          setStatusSafe(buildRagStatusText({ kind: "failed", label: runLabel, message: msg }));
        }
        if (subagentInj) return subagentInj;
        // SMOKE, G and the OKF profiles OWN the whole hook: on a clean
        // run the injection above is the subagent's answer; after an
        // escape/void/timeout the conversation resumes with NOTHING injected
        // (for okf-only that emptiness is the D3 contract: NO other resource
        // runs).
        if (sub === "S" || sub === "G" || effective === "Okf") return;
        // Every dispatch arm (G/S/Okf) is covered by this fence: nothing
        // falls through — after the closing brace only the stale-index
        // detection below remains.
      }

      // ── Stale-index detection (the only hook work left when injection is
      // off) ──
      // Staleness is only DETECTED here — the refresh itself runs detached
      // (startStaleRefresh) so this hook never blocks the agent turn: the
      // harness stays responsive while the background build runs, and the
      // fresh index is swapped in atomically when the build completes.
      const database = openDb();
      let staleTriggered = false;
      try {
        const stats = getIndexStats(database);
        if (stats.totalChunks === 0) return;

        const indexMeta = { chunks: [], files: {}, lastBuild: stats.lastBuild, embeddingModel: stats.embeddingModel };
        const now = Date.now();
        if (isIndexStale(indexMeta) && now - lastStaleCheckMs > STALE_CHECK_INTERVAL_MS) {
          lastStaleCheckMs = now;
          staleTriggered = true;
        }
      } finally {
        database.close();
      }

      // Kick off the non-blocking background refresh only AFTER the live DB
      // handle is closed, so the final atomic swap never fights our own
      // connection for the reference file.
      if (staleTriggered) {
        const task = startStaleRefresh(config, ctx);
        if (task && process.env.PI_RAG_BG_WAIT) {
          // Test/CI knob: wait for the background build to finish and swap in
          // before the turn continues. Never used in normal operation.
          await task;
        }
      }
    });
  } // end !isSubagentProcess (hook registered for the main session only)

  // ── Background stale-index refresh (non-blocking) ──
  // When the index is stale, this kicks off a DETACHED build: it reindexes
  // into a secondary database file (a name that does not exist yet) and only
  // at the very end moves the live `rag.db` reference aside, renames the new
  // file onto it and deletes the old reference file. Searches keep running
  // against the old database meanwhile — the harness is never idle and the
  // index is never half-built.
  function startStaleRefresh(config: RagConfig, ctx: ExtensionContext): Promise<unknown> | null {
    noteRagTerminal(ctx);
    if (isBuildActive()) {
      // TUI: silent — the running build already owns RAG_BUILD_STATUS_KEY (footer).
      ragQuiet(ctx, `[rag] index stale — a build is already running (${buildKind()}) — skipping this refresh`);
      return null;
    }
    if (ctx.mode === "print" && !process.env.PI_RAG_BG_WAIT) {
      // Short-lived process: a detached build would be killed at exit and only
      // leave an orphaned secondary file behind (cleaned up at next start).
      process.stderr.write(`\r\x1b[2K[rag] index stale — background refresh skipped (short-lived print session — run /rag refresh in a TUI session)\n`);
      return null;
    }

    // TUI: silent — the build progress lands in the footer (RAG_BUILD_STATUS_KEY).
    ragQuiet(ctx, `[rag] index stale — background refresh started (secondary-DB build, swaps in when done)`);
    const ui = ctx.ui;
    const safeStatus = (key: string | undefined, text?: string) => {
      try { ui.setStatus(key, text); } catch { /* ctx may be stale after shutdown */ }
    };
    const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
      try { ui.notify(msg, level); } catch { /* ctx may be stale after shutdown */ }
    };

    const task = withBuildLock("background refresh", async () => {
      const t0 = Date.now();
      try {
        // Re-walk tracked paths (async, yields to the event loop) so new files
        // — and files of newly-supported extensions, e.g. PDF/DOCX — are
        // picked up. For pre-trackedPaths indexes, fall back to refreshing
        // only known files.
        const files = config.trackedPaths.length
          ? await collectFromTrackedAsync(config)
          : Object.keys(loadIndex().files).filter(f => existsSync(f));
        if (!files.length) {
          notify("[rag] Background refresh: no tracked files found — nothing to do.", "warning");
          return;
        }
        const result = await buildAndSwapIndex({
          paths: files,
          copyExisting: true,
          progress: {
            onFile: (cur, tot, name) => safeStatus(RAG_BUILD_STATUS_KEY, `■ [bg refresh] chunking ${cur}/${tot} · ${name}`),
            onEmbed: (done, tot) => safeStatus(RAG_BUILD_STATUS_KEY, `■ [bg refresh] embedding ${done}/${tot} chunks`),
            onSave: () => safeStatus(RAG_BUILD_STATUS_KEY, "■ [bg refresh] swapping in new index…"),
          },
        });
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        ragQuiet(ctx, `[rag] background refresh done — ${result.indexed} re-indexed · ${result.chunks} chunks · index swapped in (${secs}s)`);
        notify(`[rag] Background refresh done: ${result.indexed} file(s) re-indexed · ${result.chunks} chunks · index swapped in (${secs}s).`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ragQuiet(ctx, `[rag] BACKGROUND REFRESH FAILED — store: ${getRagDir()} · previous index left untouched · error: ${msg}`);
        notify(`[rag] Background refresh FAILED — previous index left untouched. Error: ${msg}`, "error");
      } finally {
        safeStatus(RAG_BUILD_STATUS_KEY, undefined);
      }
    });

    // Fire-and-forget: the agent turn must not wait for the build.
    void task.catch(() => {});
    return task;
  }

  // ── /rag command ──
  const RAG_SUBCOMMANDS: { value: string; label: string; description: string }[] = [
    { value: "subagent",  label: "subagent",  description: "Get/set the persistent subagent profile (okf-wiki, okf-agent, all-grep-full, grep-vector; bare pops the choice list) - bench 10q: okf-wiki 78%/1.7m/65k, okf-agent 78%/99%, 1.7m/4.1m, 65k/120k, all-grep-full 99%/4.1m/120k, grep-vector 88%/2.6m/98k" },
    { value: "index",    label: "index",    description: "Index a file or directory" },
    { value: "search",   label: "search",   description: "Search the index" },
    { value: "find",     label: "find",     description: "List indexed files matching a glob" },
    { value: "status",   label: "status",   description: "Show index statistics" },
    { value: "rebuild",  label: "rebuild",  description: "Re-embed tracked files in a secondary DB, swapped in atomically (--force = from scratch)" },
    { value: "refresh",  label: "refresh",  description: "Incremental refresh — new/changed files only (auto in background when stale)" },
    { value: "clear",    label: "clear",    description: "Clear the index" },
    { value: "exclude",  label: "exclude",  description: "Manage gitignore-style exclude patterns" },
    { value: "ext",      label: "ext",      description: "Manage indexable file-extension allowlist" },
    { value: "on",       label: "on",       description: "Enable auto-injection" },
    { value: "off",      label: "off",      description: "Disable auto-injection" },
    { value: "effort",    label: "effort",    description: "Pick the grep & expand (G) child thinking level — bare pops ONLY the levels the CHILD model supports" },
    { value: "model",     label: "model",     description: "Get/set the grep & expand (G) child model (exact provider/id from pi's /model registry; bare pops the list, 'session' clears)" },
    // okf-creation toggles — full-argument values so `/rag okf creation ` offers
    // exactly on/off (the fallback filter below matches value.startsWith(prefix)).
    { value: "okf creation on",  label: "okf creation on",  description: "Keep the detached okf-creation writer child ON after grep-and-expand (G) runs (delta-only OKF bundle enrichment — never blocks the turn)" },
    { value: "okf creation off", label: "okf creation off", description: "Turn the detached okf-creation writer child OFF after grep-and-expand (G) runs" },
    { value: "help",     label: "help",     description: "Show all /rag commands" },
  ];

  pi.registerCommand("rag", {
    description: "pi-local-rag: /rag subagent|effort|model|index|search|find|status|rebuild [--force]|refresh|clear|exclude|on|off|ext|okf creation",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      // pi passes the WHOLE argument text ("model alan/q…") as `prefix` and
      // the returned item.value replaces it — so value = full argument.
      if (prefix.startsWith("model ")) {
        // value = FULL argument ("model provider/id") — pi replaces the whole
        // argument text with it; builder extracted + asserted in run-rag-commands.mjs.
        return buildModelCompletionItems(prefix.slice("model ".length), availableModelRefs(completionCtx));
      }
      if (prefix.startsWith("effort ")) {
        // Value completions are DYNAMIC — the levels THE CHILD model
        // supports (effortContext = the same ragModel > session > GREP_MODEL
        // resolution the two popup paths use), never a static list. Same
        // full-argument replacement contract as model/subagent above, which
        // stay exactly as they were.
        const space = prefix.indexOf(" ");
        const head = prefix.slice(0, space);
        const query = prefix.slice(space + 1).trim().toLowerCase();
        const effort = effortContext(completionCtx, loadConfig().ragModel || "");
        const items = effort.supported
          .filter((lvl) => lvl.startsWith(query))
          .map((lvl) => ({ value: `${head} ${lvl}`, label: lvl, description: `grep & expand (G) child · ${effort.modelId}` }));
        return items.length > 0 ? items : null;
      }
      if (prefix.startsWith("subagent ")) {
        const query = prefix.slice("subagent ".length).toLowerCase();
        const items = RAG_PROFILES
          .filter((p) => p.name.startsWith(query))
          .map((p) => ({ value: `subagent ${p.name}`, label: p.name, description: p.label }));
        return items.length > 0 ? items : null;
      }
      const filtered = RAG_SUBCOMMANDS
        .filter((s) => s.value.startsWith(prefix))
        .map((s) => ({ value: s.value, label: s.label, description: s.description }));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (args, ctx) => {
      const parts = (args || "").trim().split(/\s+/);
      const cmd = parts[0] || "status";

      // ONE composer for the save-failure notice: every
      // `/rag` try/catch around saveConfig routes through here, so the exact
      // output line (`/rag <sub>` + the NOT-persisted marker + err + config
      // path) exists ONCE in this file. `sub` is the /rag subcommand name —
      // the rendered text is IDENTICAL to the per-site blocks it replaced.
      // Machine rule preserved:
      // a config WRITE must never fail silently.
      const notifyNotPersisted = (sub: string, err: unknown): void => {
        ctx.ui.notify(
          `[rag] /rag ${sub} NOT persisted — ${err instanceof Error ? err.message : String(err)} (config: ${configFile(getRagDir())})`,
          "error",
        );
      };

      // ── index ──
      if (cmd === "index") {
        const path = parts[1] || ".";
        if (!existsSync(path)) { ctx.ui.notify(`Path not found: ${path}`, "error"); return; }
        const config = loadConfig();
        const absPath = resolve(path);
        if (!config.trackedPaths.includes(absPath)) {
          config.trackedPaths.push(absPath);
          saveConfig(config);
        }
        // Convert PDFs → TXT before indexing (skip if no convert-pdf extension).
        runPdfToTxt(absPath, (msg, level) => ctx.ui.notify(msg, level || "info"));
        const files = collectFiles(absPath, undefined, config.excludePatterns);
        if (!files.length) { ctx.ui.notify(`No indexable files found in: ${path}`, "warning"); return; }

        const total = files.length;
        ctx.ui.notify(`Found ${total} files to index`, "info");

        function progressBar(n: number, total: number, width = 24): string {
          const filled = Math.round((n / total) * width);
          return CYAN + "█".repeat(filled) + D + "░".repeat(width - filled) + RST;
        }

        // Build-aside: the index is written to a secondary database file, then
        // swapped atomically onto `rag.db` when done (old reference deleted).
        const result = await withBuildLock("index", () =>
          buildAndSwapIndex({
            paths: files,
            copyExisting: true,
            progress: {
              onFile(current, total, filename, skipped) {
                const pct = Math.round((current / total) * 100);
                const bar = progressBar(current, total);
                ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Indexing ${pct}% │ ${current}/${total} files │ ${skipped} unchanged`);
            ctx.ui.setWidget("rag", [
              `${B}${CYAN}Indexing${RST}  ${bar}  ${GREEN}${pct}%${RST}`,
              `${D}file:    ${RST}${filename}`,
              `${D}done:    ${RST}${GREEN}${current - skipped} embedded${RST}  ${D}${skipped} unchanged${RST}`,
            ]);
          },
          onChunk(ci, total, filename) {
            ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Embedding ${filename} — chunk ${ci}/${total}`);
          },
              onSave() {
                ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Saving index — swapping in new database...`);
              },
            },
          }),
        );

        ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, undefined);
        ctx.ui.setWidget("rag", undefined);

        const secs = (result.durationMs / 1000).toFixed(1);
        const ragDir = getRagDir();
        const scope = ragDir === GLOBAL_RAG_DIR() ? "global" : "project";
        ctx.ui.notify(`✅ Indexed ${result.indexed} files (${result.chunks} chunks) · ${result.skipped} unchanged · ${secs}s · tracking ${config.trackedPaths.length} path(s) · ${scope} store · built in secondary DB + atomic swap`, "info");
        return;
      }

      // ── search ──
      if (cmd === "search") {
        const query = parts.slice(1).join(" ");
        if (!query) { ctx.ui.notify("Usage: /rag search <query>", "warning"); return; }
        const index = loadIndex();
        const config = loadConfig();
        const results = await hybridSearch(query, index, 10, config.ragAlpha);
        if (!results.length) { ctx.ui.notify(`No results for: ${query}`, "warning"); return; }

        const th = ctx.ui.theme;
        const hasVectors = index.chunks.some(c => c.vector);
        const lines: string[] = [
          th.bold(th.fg("accent", "🔍 ") + `${results.length} results for "${query}"`) +
            "  " + th.fg("dim", hasVectors ? "hybrid BM25+vector" : "BM25 only"),
          "",
        ];
        for (const r of results) {
          lines.push(
            th.fg("success", basename(r.chunk.file)) +
            th.fg("muted", `:${r.chunk.lineStart}-${r.chunk.lineEnd}`) +
            "  " + th.fg("dim", `score=${r.hybrid.toFixed(2)}`)
          );
          const preview = r.chunk.content.split("\n").slice(0, 3).join("\n");
          lines.push(th.fg("dim", preview.slice(0, 200)));
          lines.push("");
        }
        ctx.ui.setWidget("rag-search", lines);
        return;
      }

      // ── on/off toggle ──
      if (cmd === "on" || cmd === "off") {
        const config = loadConfig();
        config.ragEnabled = cmd === "on";
        saveConfig(config);
        ctx.ui.notify(cmd === "on" ? "RAG auto-injection enabled" : "RAG auto-injection disabled", "info");
        return;
      }

      // ── effort: grep & expand child thinking level via PICKER (`/rag effort [level]`) ──
      // Bare → ctx.ui.select listing
      // ONLY the levels supported by THE MODEL THE CHILD WILL RUN (effortContext:
      // ragModel > session > GREP_MODEL — NOT the session model when an override is
      // set), stored level FIRST so Enter keeps it (the dialog has no preselect),
      // title names the child model + stored level. supported EMPTY (no model
      // resolved / broken registry) → ERROR notify, NEVER an empty popup.
      // Pick or arg → the pure resolveReasoning reducer (subprocessGrep.ts) — so
      // `/rag effort` edits config.ragThinkingLevel; persistence re-reads the
      // config AFTER the await (lost-update rule) + saveConfig try/catch
      // ("NOT persisted" on failure). Cancel (undefined) → silent, no change.
      // Dispatched HERE — before the end-of-dispatch unknown-subcommand error.
      if (cmd === "effort") {
        const cfg = loadConfig();
        const stored = cfg.ragThinkingLevel || "high";
        const effort = effortContext(ctx, cfg.ragModel || "");
        let choice = parts[1];
        if (!parts[1]) {
          if (!effort.supported.length) {
            ctx.ui.notify(
              `[rag] /rag effort: no thinking levels available for ${effort.modelId} (${effort.sourceNote ?? "unknown model"}) — fix the model with /rag model <ref>, or set the level explicitly with /rag effort <level>`,
              "error",
            );
            return;
          }
          const chosen = await ctx.ui.select(
            // Truthful title: "— Enter keeps it" ONLY
            // when the stored level was hoisted to entry 0 (= it IS offered);
            // otherwise Enter would CHANGE the level and the title says so.
            buildEffortSelectTitle(effort.modelId, stored, effort.supported),
            buildEffortSelectOptions(effort.supported, stored),
          );
          if (chosen === undefined) return; // cancelled — no change
          choice = chosen;
        }
        const outcome = resolveReasoning(choice, effort.supported, stored, effort.modelId);
        if (outcome.kind === "error") { ctx.ui.notify(outcome.line, "error"); return; }
        if (outcome.kind === "show") { ctx.ui.notify(outcome.line, "info"); return; }
        // Re-read AFTER the dialog (the picker can take seconds) — set ONLY
        // ragThinkingLevel on the FRESH object.
        const fresh = loadConfig();
        // NIT 3 (mirrors the /rag model unchanged guard): picking the level the
        // config ALREADY holds (case-insensitive, vs the FRESH value) must not
        // write — info notify only, no saveConfig.
        const freshStored = fresh.ragThinkingLevel || stored;
        if (outcome.level.toLowerCase() === freshStored.toLowerCase()) {
          ctx.ui.notify(`rag effort unchanged: ${outcome.level}`, "info");
          return;
        }
        fresh.ragThinkingLevel = outcome.level;
        try {
          saveConfig(fresh);
        } catch (err) {
          // Machine rule: a config WRITE must never fail silently.
          notifyNotPersisted("effort", err);
          return;
        }
        ctx.ui.notify(outcome.line, "info");
        return;
      }

      // ── model: grep & expand child model assignment (`/rag model [assignment]`) ──
      // bare → a POPUP of the registry — "exactly like pi /model":
      // SAME source (availableModelRefs = modelRuntime.getAvailable()),
      // rendered through ctx.ui.select because ModelSelectorComponent is an
      // internal TUI component extensions do not get (no preselect → entry 0
      // = current effective + marker, entry 1 = THE clear entry, rest sorted
      // provider/id asc — buildModelSelectOptions). A BROKEN registry errors
      // BEFORE the popup; on pick the label is re-validated with
      // matchModelReference (never trusted blindly), config RE-READ AFTER the
      // await (lost-update rule), ONLY ragModel written, saveConfig in the
      // try/catch that notifies "NOT persisted"; cancel → silent, no change.
      // with arg → matched against THE SAME registry source pi's /model uses
      // (ctx.modelRegistry.getAvailable(), findExactModelReferenceMatch
      // semantics), then persisted as config.ragModel — rejected input errors
      // with close candidates and saves NOTHING (no silent fallback);
      // 'session' / 'default' clears the assignment.
      if (cmd === "model") {
        const cfg = loadConfig();
        const detail = resolveGrepModelDetail({ ctx, ragModel: cfg.ragModel });
        if (!parts[1]) {
          const regErr = registryUnavailable(ctx);
          if (regErr) {
            ctx.ui.notify(
              `[rag] /rag model — model registry UNAVAILABLE (${regErr}) — cannot show the model list (fix the registry; /rag model session clears the stored assignment)`,
              "error",
            );
            return;
          }
          const refs = availableModelRefs(ctx);
          const chosen = await ctx.ui.select(
            `RAG model — current: ${detail.model} (${modelSourceText(detail.source)})${detail.fallbackNote ? ` — ${detail.fallbackNote}` : ""} — Enter keeps it`,
            buildModelSelectOptions(detail.model, refs),
          );
          if (chosen === undefined) return; // cancelled — no change
          const picked = parseModelPick(chosen);
          // Re-read AFTER the await (lost-update rule) — set ONLY ragModel on
          // the FRESH object; the write can never fail silently.
          const fresh = loadConfig();
          const was = fresh.ragModel || "(none)";
          if (picked.kind === "clear") {
            if (!fresh.ragModel) { ctx.ui.notify("rag model unchanged: no assignment (session model)", "info"); return; }
            fresh.ragModel = "";
            try {
              saveConfig(fresh);
            } catch (err) {
              notifyNotPersisted("model", err);
              return;
            }
            ctx.ui.notify(`[rag] ragModel cleared (was ${was}) — next grep & expand run uses the session model`, "info");
            return;
          }
          const refsNow = availableModelRefs(ctx);
          const match = matchModelReference(picked.ref, refsNow); // never trust the label blindly
          if (!match) {
            // The ONE shared no-match line — same string
            // the with-arg reducer composes, so the texts cannot drift.
            ctx.ui.notify(noModelMatchLine(picked.ref, refsNow), "error");
            return;
          }
          const ref = `${match.provider}/${match.id}`;
          // Guard: bare pick of entry 0 = the EFFECTIVE model
          // while NO assignment is stored (the fresh-config default) must be
          // answered "unchanged" and write NOTHING — the old
          // `was = … || "(none)"` compare could never match "(none)", so Enter
          // silently pinned the effective model into config.ragModel. Effective
          // model re-derived from the FRESH config (lost-update rule); the
          // guard sits BEFORE the write.
          const effectiveNow = resolveGrepModelDetail({ ctx, ragModel: fresh.ragModel }).model;
          if (shouldPinModelPick(fresh.ragModel, ref, effectiveNow)) {
            ctx.ui.notify("rag model unchanged: no assignment (session model applies)", "info");
            return;
          }
          if (was.toLowerCase() === ref.toLowerCase()) {
            const now = resolveGrepModelDetail({ ctx, ragModel: fresh.ragModel });
            ctx.ui.notify(`rag model unchanged: ${ref} (source: ${modelSourceText(now.source)})`, "info");
            return;
          }
          fresh.ragModel = ref;
          try {
            saveConfig(fresh);
          } catch (err) {
            notifyNotPersisted("model", err);
            return;
          }
          ctx.ui.notify(`[rag] ragModel → ${ref} (was ${was}) — applies from the next grep & expand run`, "info");
          return;
        }
        const outcome = resolveModelAssignment(parts[1], availableModelRefs(ctx), {
          assigned: cfg.ragModel || undefined,
          effective: detail.model,
          source: modelSourceText(detail.source),
          // registryUnavailable probe: a BROKEN registry (getAvailable threw /
          // getError() set) must say so in the error line instead of implying
          // "(registry empty)" — non-throwing distinguishable outcome.
        }, registryUnavailable(ctx));
        if (outcome.kind === "error") { ctx.ui.notify(outcome.line, "error"); return; }
        if (outcome.kind === "show") {
          ctx.ui.notify(detail.fallbackNote ? `${outcome.line} — ${detail.fallbackNote}` : outcome.line, "info");
          return;
        }
        cfg.ragModel = outcome.kind === "clear" ? "" : outcome.ref;
        try {
          saveConfig(cfg);
        } catch (err) {
          // Machine rule: a config WRITE must never fail silently.
          notifyNotPersisted("model", err);
          return;
        }
        ctx.ui.notify(outcome.line, "info");
        return;
      }

      // ── subagent: persistent dispatch profile (`/rag subagent [name]`) ──
      // no arg → interactive ctx.ui.select (ExtensionUIContext.select IS on
      // the command surface; no preselect option exists in
      // ExtensionUIDialogOptions, so the CURRENT profile is listed FIRST —
      // the selector opens on entry 0 = Enter keeps it) — the pick persists;
      // with arg → validated case-insensitively against the three names,
      // unknown → error listing them (no silent fallback).
      if (cmd === "subagent") {
        const cfg = loadConfig();
        const stored = normalizeRagProfile(cfg.ragProfile);
        if (stored.fellBack) {
          // Invalid STORED value at read time → automatic fallback + one warn line.
          ctx.ui.notify(`[rag] stored ragProfile "${cfg.ragProfile}" invalid — falling back to "${stored.profile}"`, "warning");
        }
        if (!parts[1]) {
          // Default-mismatch fallback by the DEFAULT PROFILE NAME (never a
          // positional index): normalizeRagProfile already guarantees
          // stored.profile is a live RAG_PROFILES member, so this second find
          // only matters if the row set changes under us (DEFAULT_RAG_PROFILE
          // is pinned by run-okf-subprocess.mjs, so the find always hits).
          const defaultProfile = RAG_PROFILES.find((p) => p.name === DEFAULT_RAG_PROFILE)!;
          const current = RAG_PROFILES.find((p) => p.name === stored.profile) ?? defaultProfile;
          const ordered = [
            current,
            ...RAG_PROFILES.filter((p) => p.name !== current.name),
          ];
          const chosen = await ctx.ui.select(
            `RAG subagent profile (current: ${current.name} — Enter keeps it)`,
            ordered.map((p) => p.label),
          );
          if (chosen === undefined) return; // cancelled — no change
          const picked = RAG_PROFILES.find((p) => p.label === chosen);
          const outcome = resolveProfileChoice(picked?.name ?? chosen, stored.profile);
          if (outcome.kind === "error") { ctx.ui.notify(outcome.line, "error"); return; }
          if (outcome.kind === "show" || outcome.profile === stored.profile) {
            ctx.ui.notify(`subagent profile unchanged: ${stored.profile}`, "info");
            return;
          }
          // Re-read AFTER the dialog — ctx.ui.select can take seconds, so the
          // pre-dialog `cfg` snapshot must NOT be written back (it would revert
          // every change made meanwhile). Set ONLY ragProfile on the FRESH object.
          const fresh = loadConfig();
          fresh.ragProfile = outcome.profile;
          try {
            saveConfig(fresh);
          } catch (err) {
            notifyNotPersisted("subagent", err);
            return;
          }
          ctx.ui.notify(outcome.line, "info");
          return;
        }
        const outcome = resolveProfileChoice(parts[1], stored.profile);
        if (outcome.kind === "error") { ctx.ui.notify(outcome.line, "error"); return; }
        if (outcome.kind === "show") { ctx.ui.notify(outcome.line, "info"); return; }
        cfg.ragProfile = outcome.profile;
        try {
          saveConfig(cfg);
        } catch (err) {
          notifyNotPersisted("subagent", err);
          return;
        }
        ctx.ui.notify(outcome.line, "info");
        return;
      }

      // ── okf creation: detached OKF-bundle enrichment after G runs ──
      // Word-joined two-token subcommand (`/rag okf creation [on|off]`).
      // Bare → status line + ctx.ui.select (CURRENT value first — the exact
      // /rag subagent pattern; no preselect option exists in the dialog
      // type); on|off → pure resolveOkfCreationChoice reducer (config.ts) →
      // loadConfig copy + saveConfig + the reducer's confirmation line
      // verbatim; anything else → the reducer's error listing `on, off`.
      // The stored flag gates the fire-and-forget writer call in the G arm
      // (startDetachedOkfCreation — never awaited, never injected, no UI).
      if (cmd === "okf" && parts[1] && parts[1].toLowerCase() === "creation") {
        const cur = loadConfig().ragOkfCreation !== false ? "on" : "off";
        const outcome = resolveOkfCreationChoice(parts[2], cur);
        if (outcome.kind === "error") { ctx.ui.notify(outcome.line, "error"); return; }
        if (outcome.kind === "show") {
          ctx.ui.notify(outcome.line, "info");
          const chosen = await ctx.ui.select(
            `okf-creation (creation OKF after grep runs) — current: ${outcome.on ? "on" : "off"} (Enter keeps it)`,
            outcome.on ? ["On", "Off"] : ["Off", "On"],
          );
          if (chosen === undefined) return; // cancelled — no change
          const picked = resolveOkfCreationChoice(chosen, outcome.on ? "on" : "off");
          if (picked.kind !== "set") { ctx.ui.notify(picked.line, "error"); return; }
          if (picked.on === outcome.on) { ctx.ui.notify(`okf-creation unchanged: ${cur}`, "info"); return; }
          // Re-read AFTER the dialog (ctx.ui.select can take seconds) — ONLY
          // ragOkfCreation is written on the FRESH config, same as /rag subagent.
          const freshSelect = loadConfig();
          freshSelect.ragOkfCreation = picked.on;
          try {
            saveConfig(freshSelect);
          } catch (err) {
            notifyNotPersisted("okf creation", err);
            return;
          }
          ctx.ui.notify(picked.line, "info");
          return;
        }
        // set — the value changed (an unchanged pick never writes config).
        if ((outcome.on ? "on" : "off") === cur) { ctx.ui.notify(`okf-creation unchanged: ${cur}`, "info"); return; }
        const fresh = loadConfig();
        fresh.ragOkfCreation = outcome.on;
        try {
          saveConfig(fresh);
        } catch (err) {
          notifyNotPersisted("okf creation", err);
          return;
        }
        ctx.ui.notify(outcome.line, "info");
        return;
      }

      // ── rebuild ──
      if (cmd === "rebuild") {
        // Parse --force flag from any position after "rebuild".
        const rebuildArgs = parts.slice(1);
        const force = rebuildArgs.includes("--force");

        const database = openDb();
        const config = loadConfig();
        try {
          const t0 = Date.now();
          const elapsed = () => { const s = Math.floor((Date.now() - t0) / 1000); return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`; };

          const indexedRows = database.prepare("SELECT path, hash, embedded FROM files").all() as Array<{ path: string; hash: string; embedded: number }>;
          const indexed = new Map<string, { hash: string; embedded: number }>(indexedRows.map(f => [normalizePath(f.path), { hash: f.hash, embedded: f.embedded }]));

          // Walking tracked paths can stall the event loop on large trees
          // (45k+ files). Use the async variant + yield up-front so the user
          // gets immediate feedback before the heavy work begins.
          ctx.ui.notify("Scanning tracked paths…", "info");
          const trackedFiles = await collectFromTrackedAsync(config);

          // Detect what actually changed WITHOUT the expensive extraction pass.
          // fileHashAsync computes the same hash extractText stores, in seconds.
          ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, "■ Rebuilding — scanning files");
          const hashes = await fileHashAsync(trackedFiles, (done, total) => {
            ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Rebuilding — scanning files ${done}/${total}  ${elapsed()}`);
          });

          const presentInIndex = new Set<string>();
          const newFiles: string[] = [];
          const changedFiles: string[] = [];
          for (const f of trackedFiles) {
            const nf = normalizePath(f);
            const rec = indexed.get(nf);
            if (!rec) { newFiles.push(f); continue; }
            presentInIndex.add(nf);
            if (rec.hash !== hashes.get(nf)) changedFiles.push(f);
          }

          // Files in the index but no longer present (deleted, excluded, or untracked).
          // They are pruned in the NEW database by the build (deletePaths) —
          // the live database is never modified during a build.
          const droppedFiles = [...indexed.keys()].filter(f => !presentInIndex.has(f));

          // Incremental default: only new + changed files are re-read/re-chunked/
          // re-embedded. Unchanged files keep their existing vectors — which is
          // what makes a normal rebuild finish in seconds instead of minutes.
          // --force: from-scratch build (copyExisting=false) — re-reads +
          // re-chunks + re-embeds the whole corpus ("I changed the embedding
          // model / want a full re-embed" path).
          const dirty = force ? [...new Set(trackedFiles)] : [...new Set([...changedFiles, ...newFiles])];

          if (!trackedFiles.length && !indexed.size) {
            ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, undefined);
            ctx.ui.notify("No files to rebuild. Run /rag index <path> first.", "warning");
            return;
          }

          ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, undefined);
          ctx.ui.notify(`Rebuilding: ${dirty.length} to re-embed · ${trackedFiles.length - dirty.length} unchanged kept · ${droppedFiles.length} pruned${force ? " (FORCED full re-embed)" : ""}`, "info");
          if (dirty.length > 200) ctx.ui.notify(`⚠️  Re-embedding ${dirty.length} files — this can take several minutes and stays near 0% CPU while it reads from disk. The index stays intact for files already processed.`, "warning");

          // (With --force and an empty tracked set we still build, so the
          // index ends up wiped — that's the point of a forced full rebuild.)
          if (!dirty.length && !force) {
            ctx.ui.notify(`✅ Index up to date — nothing to re-embed (${elapsed()}).`, "info");
            return;
          }

          // Yield so the TUI can paint the "Rebuilding" message before
          // indexFiles starts hammering the event loop.
          await new Promise<void>(r => setTimeout(r, 0));

          function progressBar(n: number, total: number, width = 24): string {
            const filled = Math.round((n / total) * width);
            return CYAN + "█".repeat(filled) + D + "░".repeat(width - filled) + RST;
          }

          // Build-aside: the rebuild is written to a secondary database file,
          // then swapped atomically onto `rag.db` when done (old reference
          // file deleted). The live index serves searches the whole time.
          const result = await withBuildLock("rebuild", () =>
            buildAndSwapIndex({
              paths: dirty,
              force,
              copyExisting: !force,
              deletePaths: force ? undefined : droppedFiles,
              progress: {
                onFile(current, total, filename, skipped) {
                  const pct = Math.round((current / total) * 100);
                  const bar = progressBar(current, total);
                  ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ [chunking] ${pct}% │ ${current}/${total} │ ${skipped} skipped │ ${elapsed()}`);
                  ctx.ui.setWidget("rag", [
                    `${B}${CYAN}Rebuilding${RST}  ${bar}  ${GREEN}${pct}%${RST}`,
                    `${D}file:    ${RST}${filename}`,
                    `${D}done:    ${RST}${GREEN}${current - skipped} re-embedded${RST}  ${D}${skipped} unchanged${RST}`,
                  ]);
                },
                onEmbed(done, total) {
                  const pct = Math.round((done / total) * 100);
                  const bar = progressBar(done, total);
                  ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ [embedding] ${pct}% │ ${done}/${total} chunks │ ${elapsed()}`);
                  ctx.ui.setWidget("rag", [
                    `${B}${CYAN}Embedding${RST}  ${bar}  ${GREEN}${pct}%${RST}`,
                    `${D}chunks:  ${RST}${done}/${total}`,
                  ]);
                },
                onChunk(ci, total, filename) {
                  ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Embedding ${filename} — chunk ${ci}/${total}`);
                },
                onSave() {
                  ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Saving index — swapping in new database...`);
                },
              },
            }),
          );

          ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, undefined);
          ctx.ui.setWidget("rag", undefined);

          const secs = (result.durationMs / 1000).toFixed(1);
          ctx.ui.notify(`✅ Rebuilt: ${result.indexed} re-indexed · ${result.skipped} unchanged · ${droppedFiles.length} deleted · ${result.chunks} chunks · ${secs}s`, "info");
        } finally {
          database.close();
        }
        return;
      }

      // ── refresh (on-demand equivalent of the 24h auto-refresh) ──
      if (cmd === "refresh") {
        const config = loadConfig();
        const index = loadIndex();
        // Walking tracked paths can stall the event loop on large trees —
        // use the async variant + yield up-front.
        ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, "■ Refreshing — scanning files");
        const files = config.trackedPaths.length
          ? await collectFromTrackedAsync(config)
          : Object.keys(index.files).filter(f => existsSync(f));
        if (!files.length) {
          ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, undefined);
          ctx.ui.notify("No tracked files to refresh. Run /rag index <path> first.", "warning");
          return;
        }

        ctx.ui.notify(`Refreshing ${files.length} files...`, "info");

        function progressBar(n: number, total: number, width = 24): string {
          const filled = Math.round((n / total) * width);
          return CYAN + "█".repeat(filled) + D + "░".repeat(width - filled) + RST;
        }

        // Build-aside + atomic swap (the live index serves searches meanwhile).
        const result = await withBuildLock("refresh", () =>
          buildAndSwapIndex({
            paths: files,
            copyExisting: true,
            progress: {
              onFile(current, total, filename, skipped) {
                const pct = Math.round((current / total) * 100);
                const bar = progressBar(current, total);
                ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Refreshing ${pct}% │ ${current}/${total} │ ${skipped} unchanged`);
                ctx.ui.setWidget("rag", [
                  `${B}${CYAN}Refreshing${RST}  ${bar}  ${GREEN}${pct}%${RST}`,
                  `${D}file:    ${RST}${filename}`,
                  `${D}done:    ${RST}${GREEN}${current - skipped} new/changed${RST}  ${D}${skipped} unchanged${RST}`,
                ]);
              },
              onChunk(ci, total, filename) {
                ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Embedding ${filename} — chunk ${ci}/${total}`);
              },
              onSave() {
                ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, `■ Saving index — swapping in new database...`);
              },
            },
          }),
        );

        ctx.ui.setStatus(RAG_BUILD_STATUS_KEY, undefined);
        ctx.ui.setWidget("rag", undefined);

        const secs = (result.durationMs / 1000).toFixed(1);
        ctx.ui.notify(`✅ Refreshed ${result.indexed} new/changed · ${result.skipped} unchanged · ${result.chunks} chunks · ${secs}s`, "info");
        return;
      }

      // ── ext (configure file extensions) ──
      if (cmd === "ext") {
        const sub = (parts[1] || "list").toLowerCase();
        const config = loadConfig();

        if (sub === "list") {
          const th = ctx.ui.theme;
          const active = Array.from(resolveExtensions(config)).sort();
          const lines: string[] = [
            th.bold("Active file extensions") + "  " + th.fg("dim", `(${active.length})`),
            th.fg("muted", "  " + active.join(" ")),
          ];
          if (config.extraExtensions.length)
            lines.push("  " + th.fg("dim", "extra:   ") + th.fg("success", config.extraExtensions.join(" ")));
          if (config.excludeExtensions.length)
            lines.push("  " + th.fg("dim", "excluded:") + " " + th.fg("warning", config.excludeExtensions.join(" ")));
          lines.push("", th.fg("dim", "Edit via /rag ext add <.ext> / remove <.ext> / reset"));
          ctx.ui.setWidget("rag-ext", lines);
          return;
        }

        if (sub === "add") {
          const ext = normalizeExt(parts[2] || "");
          if (!ext) { ctx.ui.notify("Usage: /rag ext add <.ext>", "warning"); return; }
          config.excludeExtensions = config.excludeExtensions.filter(e => normalizeExt(e) !== ext);
          if (!config.extraExtensions.map(normalizeExt).includes(ext)) config.extraExtensions.push(ext);
          saveConfig(config);
          ctx.ui.notify(`Added ${ext} to indexable extensions. Run /rag index <path> to pick up matching files.`, "info");
          return;
        }

        if (sub === "remove" || sub === "rm") {
          const ext = normalizeExt(parts[2] || "");
          if (!ext) { ctx.ui.notify("Usage: /rag ext remove <.ext>", "warning"); return; }
          const wasExtra = config.extraExtensions.map(normalizeExt).includes(ext);
          config.extraExtensions = config.extraExtensions.filter(e => normalizeExt(e) !== ext);
          if (!wasExtra && !config.excludeExtensions.map(normalizeExt).includes(ext)) config.excludeExtensions.push(ext);
          saveConfig(config);
          ctx.ui.notify(`Removed ${ext} from indexable extensions.`, "info");
          return;
        }

        if (sub === "reset") {
          config.extraExtensions = [];
          config.excludeExtensions = [];
          saveConfig(config);
          ctx.ui.notify("Extension list reset to defaults.", "info");
          return;
        }

        ctx.ui.notify("Usage: /rag ext list|add <.ext>|remove <.ext>|reset", "warning");
        return;
      }

      // ── clear ──
      if (cmd === "clear") {
        if (isBuildActive()) {
          ctx.ui.notify("A build is running — wait for it to finish, then clear the index.", "warning");
          return;
        }
        const database = openDb();
        try {
          database.exec(`
            DELETE FROM chunks_vec;
            DELETE FROM chunks;
            DELETE FROM files;
            DELETE FROM metadata;
            INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild');
          `);
        } finally {
          database.close();
        }
        ctx.ui.notify("Index cleared.", "info");
        return;
      }

      // ── exclude ──
      if (cmd === "exclude") {
        const config = loadConfig();
        const expr = parts.slice(1).join(" ").trim();
        const th = ctx.ui.theme;

        if (!expr) {
          if (!config.excludePatterns.length) {
            ctx.ui.notify("No exclude patterns set. Add one with: /rag exclude <pattern>", "info");
            return;
          }
          const lines: string[] = [
            th.bold(`Exclude patterns (${config.excludePatterns.length})`),
            "",
          ];
          for (const p of config.excludePatterns) lines.push("  " + th.fg("muted", p));
          ctx.ui.setWidget("rag-exclude", lines);
          return;
        }

        if (expr.startsWith("-")) {
          const target = expr.slice(1);
          const before = config.excludePatterns.length;
          config.excludePatterns = config.excludePatterns.filter(p => p !== target);
          if (config.excludePatterns.length === before) {
            ctx.ui.notify(`Pattern not found: ${target}`, "warning");
            return;
          }
          saveConfig(config);
          ctx.ui.notify(`✅ Removed exclude: ${target} · ${config.excludePatterns.length} pattern(s) remain. Run /rag rebuild to re-apply.`, "info");
          return;
        }

        if (config.excludePatterns.includes(expr)) {
          ctx.ui.notify(`Already excluded: ${expr}`, "warning");
          return;
        }
        config.excludePatterns.push(expr);
        saveConfig(config);
        ctx.ui.notify(`✅ Added exclude: ${expr} · ${config.excludePatterns.length} pattern(s) total. Run /rag rebuild to re-apply.`, "info");
        return;
      }

      // ── find ──
      if (cmd === "find") {
        const glob = parts.slice(1).join(" ").trim();
        if (!glob) {
          ctx.ui.notify("Usage: /rag find <glob>   e.g. *.html, page*, foo.js, src/*.ts", "warning");
          return;
        }

        const index = loadIndex();
        const cwd = process.cwd();
        const ig = ignore().add([glob]);

        const matches: string[] = [];
        for (const fp of Object.keys(index.files)) {
          const rel = relative(cwd, fp);
          const candidate = rel && !rel.startsWith("..") ? rel : basename(fp);
          if (ig.ignores(candidate)) matches.push(fp);
        }
        matches.sort();

        if (!matches.length) {
          ctx.ui.notify(`No indexed files match: ${glob}`, "warning");
          return;
        }
        const th = ctx.ui.theme;
        const lines: string[] = [
          th.bold(`🔍 ${matches.length} indexed file${matches.length === 1 ? "" : "s"} matching "${glob}"`),
          "",
        ];
        for (const fp of matches) lines.push(th.fg("success", fp));
        ctx.ui.setWidget("rag-find", lines);
        return;
      }

      // ── help ──
      if (cmd === "help") {
        const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
        const cmds: [string, string][] = [
          ["/rag subagent [name]",    "Get/set the profile (okf-wiki, okf-agent, all-grep-full, grep-vector) — bare pops the choice list - bench 10q: okf-wiki 78%/1.7m/65k, okf-agent 78%/99%, 1.7m/4.1m, 65k/120k, all-grep-full 99%/4.1m/120k, grep-vector 88%/2.6m/98k"],
          ["/rag index <path>",       "Index a file or directory (builds in a secondary DB, swaps in atomically)"],
          ["/rag search <query>",     "Hybrid BM25 + vector search over the index"],
          ["/rag find <glob>",        "List indexed files matching a glob (e.g. *.ts, src/*)"],
          ["/rag status",             "Show index stats and active configuration"],
          ["/rag rebuild [--force]",  "Re-embed tracked files (build-aside + atomic swap); --force = from-scratch DB"],
          ["/rag refresh",            "Incremental refresh — only new/changed files (stale index auto-refreshes in the BACKGROUND)"],
          ["/rag clear",              "Delete all indexed chunks"],
          ["/rag exclude <pattern>",  "Add a gitignore-style exclude pattern (omit to list; -<pattern> to remove)"],
          ["/rag ext list|add|remove|reset", "Manage the indexable file-extension allowlist"],
          ["/rag on",                 "Enable automatic RAG injection before each agent turn"],
          ["/rag off",                "Disable automatic RAG injection"],
          ["/rag effort [level]",     "Pick the grep & expand (G) child thinking level — bare pops ONLY the levels the child model supports"],
          ["/rag model [ref]",        "Get/set the grep & expand (G) child model ('session' clears) — bare pops pi's model list"],
          ["/rag okf creation [on|off]", "Detached okf-creation writer enriching the OKF bundle(s) after G runs (bare = status + On/Off picker)"],
          ["/rag help",               "Show this help"],
        ];
        const COL = 36;
        const th = ctx.ui.theme;
        const lines: string[] = [th.bold("pi-local-rag commands"), ""];
        for (const [usage, desc] of cmds) {
          lines.push("  " + th.fg("success", pad(usage, COL)) + "  " + th.fg("dim", desc));
        }
        lines.push("", "  " + th.fg("dim", RAG_HELP_EFFORT_FOOTER));
        ctx.ui.setWidget("rag-help", lines);
        return;
      } else if (cmd !== "status") {
        // Unknown subcommand must NOT silently render the status widget
        // (`/rag nonsense` — an unknown subcommand — used to show status,
        // ignoring its args). Status stays reachable via plain `/rag` /
        // `/rag status` only.
        ctx.ui.notify(`unknown /rag subcommand "${cmd}"${cmd === "okf" ? ` — use "/rag okf creation [on|off]"` : ""} — see /rag help`, "error");
        return;
      }

      // ── status (default) ──
      const index = loadIndex();
      const config = loadConfig();
      // Profile + model rows: read-time fallback/validation of the stored values.
      const profile = normalizeRagProfile(config.ragProfile);
      const profileMeta = RAG_PROFILES.find((p) => p.name === profile.profile);
      if (profile.fellBack) {
        ctx.ui.notify(`[rag] stored ragProfile "${config.ragProfile}" invalid — showing "${profile.profile}" (run /rag subagent to fix)`, "warning");
      }
      const dModel = resolveGrepModelDetail({ ctx, ragModel: config.ragModel });
      // Truthful subprocess row: ONE shared reader — buildSubprocessStatusTag → effectiveFrom
      // is the same composition the hook dispatches on, so a hand-edited
      // `"ragSubprocess": null` cannot show status `null` vs hook "G" (the
      // normalizeRagSubprocess default); the
      // profile override is re-shown whenever it changed the value, and
      // "(hook inactive)" is appended whenever ragSubagentHookBlocking is off
      // — the whole dispatch block sits behind that gate, so the widget never
      // prints a subprocess as active when the hook would not run it.
      const subTag = buildSubprocessStatusTag(config);
      const fileCount = Object.keys(index.files).length;
      const totalTokens = index.chunks.reduce((sum, c) => sum + c.tokens, 0);
      const embeddedCount = countEmbeddedVectors();
      const vectorCoverage = index.chunks.length ? Math.round(embeddedCount / index.chunks.length * 100) : 0;

      const th = ctx.ui.theme;
      const label = (k: string) => th.fg("dim", k.padEnd(18));
      const val = (v: string | number) => th.fg("success", String(v));
      const ragDir = getRagDir();
      const scope = ragDir === GLOBAL_RAG_DIR() ? "global" : "project";
      const lines: string[] = [
        th.bold("🔍 pi-local-rag"),
        "",
        "  " + label("Files indexed:")  + val(fileCount),
        "  " + label("Chunks:")         + val(index.chunks.length),
        "  " + label("Vectors:")        + val(embeddedCount) + "  " + th.fg("dim", `(${vectorCoverage}% coverage)`),
        "  " + label("Total tokens:")   + val(totalTokens.toLocaleString()),
        "  " + label("Embedding model:") + th.fg("dim", index.embeddingModel || "none"),
        "  " + label("Last build:")     + (index.lastBuild || th.fg("dim", "never")),
        "  " + label("Build in flight:") + (isBuildActive() ? th.fg("warning", `yes (${buildKind()})`) : th.fg("dim", "no")),
        "  " + label("Storage:")        + th.fg("dim", `${ragDir} (${scope})`),
        "",
        "  " + label("RAG injection:")  +
          (config.ragEnabled ? th.fg("success", "enabled") : th.fg("warning", "disabled")) +
          th.fg("dim", `  ${subTag}  timeout=${config.ragSubagentHookTimeoutMs}ms  topK=${config.ragTopK}  threshold=${config.ragScoreThreshold}  alpha=${config.ragAlpha}`),
        buildProfileStatusRow(th, profile, config.ragProfile, profileMeta?.label),
        // okf-creation row: directly UNDER the ragProfile row (determinate
        // order), same padEnd(18) label style; `!== false` = the exact hook read
        // (an absent legacy key renders `on`).
        buildOkfCreationStatusRow(th, config.ragOkfCreation !== false),
        buildGrepModelStatusRow(th, dModel, config.ragModel),
      ];

      if (fileCount) {
        lines.push("", "  " + th.bold("File types:"));
        const byExt: Record<string, number> = {};
        for (const f of Object.keys(index.files)) byExt[extname(f)] = (byExt[extname(f)] || 0) + 1;
        for (const [ext, count] of Object.entries(byExt).sort((a, b) => b[1] - a[1]).slice(0, 8)) {
          lines.push("    " + th.fg("muted", ext) + "  " + th.fg("dim", String(count)));
        }
      }

      lines.push("", "  " + th.bold("Tracked paths:"));
      if (config.trackedPaths.length) {
        for (const p of config.trackedPaths) lines.push("    " + th.fg("muted", p));
      } else {
        lines.push("    " + th.fg("dim", "(none — run /rag index <path> to track)"));
      }

      lines.push("", "  " + th.bold("Exclude patterns:"));
      if (config.excludePatterns.length) {
        for (const p of config.excludePatterns) lines.push("    " + th.fg("muted", p));
      } else {
        lines.push("    " + th.fg("dim", "(none — add with /rag exclude <pattern>)"));
      }

      ctx.ui.setWidget("rag-status", lines);
    },
  });

  // ── Tools (gated: main session vs rag-query child) ──
  if (!isSubagentProcess) {
    // Main session: manual indexing stays a feature — rag_index is the ONLY
    // rag tool the main session sees (retrieval tools are child-only).
    pi.registerTool({
      name: "rag_index",
      label: "RAG index",
      description: "Index a file or directory into the local pi-local-rag pipeline. Chunks text files (including PDF and DOCX), generates embeddings, stores for hybrid BM25+vector search.",
      parameters: Type.Object({
        path: Type.String({ description: "File or directory path to index" }),
      }),
      execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
        noteRagTerminal(ctx); // OCR/chunking stderr guards deep in the build need mode+notify
        if (!existsSync(params.path)) return { content: [{ type: "text" as const, text: `Path not found: ${params.path}` }], details: undefined };
        const config = loadConfig();
        const absPath = resolve(params.path);
        if (!config.trackedPaths.includes(absPath)) {
          config.trackedPaths.push(absPath);
          saveConfig(config);
        }
        // Convert PDFs → TXT before indexing.
        runPdfToTxt(absPath);
        const files = collectFiles(absPath, undefined, config.excludePatterns);
        if (!files.length) return { content: [{ type: "text" as const, text: `No indexable files found in: ${params.path}` }], details: undefined };
        // Build-aside + atomic swap: the index is written to a secondary
        // database file first; `rag.db` is replaced only when the build is done
        // (the previous reference file is deleted).
        const result = await withBuildLock("index", () =>
          buildAndSwapIndex({ paths: files, copyExisting: true, progress: {} }),
        );
        if (!ragTuiActive(ctx)) process.stderr.write(`\n`); // never open a raw line in the TUI prompt space
        return { content: [{ type: "text" as const, text: `Indexed ${result.indexed} files (${result.chunks} chunks, embeddings generated). ${result.skipped} unchanged. ${(result.durationMs / 1000).toFixed(1)}s — built in a secondary database and swapped in atomically.` }], details: undefined };
      },
    });
  } else {
    // Rag-query child (env PI_RAG_SUBAGENT=1): retrieval tools only. The hook
    // is never registered here — no recursion.

    // Deterministic retrieval budget (per child process): the wall-time cap
    // cannot be left to the model's self-pacing — it keeps searching past the
    // point where the mandatory write still fits. Two separate budgets (query
    // / expand) bound the rag_query/rag_expand tools this child window
    // registers and force the final write once both are spent (budgets for
    // any child that exposes these tools).
    let queryCalls = 0;
    let expandCalls = 0;
    const MAX_QUERY_CALLS = 8;
    const MAX_EXPAND_CALLS = 8;
    const budgetExhausted = (kind: "QUERY" | "EXPAND", max: number) => ({
      content: [{ type: "text" as const, text: `${kind} BUDGET EXHAUSTED (${max}/${max}) — ${kind.toLowerCase()}ing is no longer possible. Run the coverage self-check silently: if every prompt sub-ask has supporting material, issue the \`write\` call NOW; otherwise spend the remaining ${kind === "QUERY" ? "rag_expand" : "rag_query"} calls only on the missing sub-asks, then write.` }],
      details: undefined,
    });

    // The child is a narrow orchestrator over deterministic tools — default
    // reasoning only burns the 120 s budget (verified on the ALAN endpoint:
    // chat_template_kwargs.enable_thinking=false ⇒ 0 reasoning tokens and
    // ~10x lower latency; the TOP-LEVEL enable_thinking field is ignored by
    // the endpoint). EXCEPTION — a child that EXPLICITLY requested reasoning
    // this turn (pi sends top-level enable_thinking=true iff the model entry
    // declares `reasoning: true` AND the spawn passed --thinking, e.g. the
    // grep & expand (G) researcher): pin the template-level switch ON instead, so its
    // thinking blocks stream into the live panel. Unrequested children keep
    // the proven suppression unchanged.
    pi.on("before_provider_request", (event) => {
      const payload = event.payload as Record<string, unknown> | undefined;
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const ctk = (payload.chat_template_kwargs ?? {}) as Record<string, unknown>;
        payload.chat_template_kwargs = payload.enable_thinking === true
          ? { ...ctk, enable_thinking: true }
          : { ...ctk, enable_thinking: false };
      }
      return event.payload;
    });

    pi.registerTool({
      name: "rag_query",
      label: "RAG query",
      description: "Search the local pi-local-rag index using hybrid BM25+vector search. Returns relevant chunks with file paths, line numbers, and relevance scores.",
      parameters: Type.Object({
        query: Type.String({ description: "Search query" }),
        limit: Type.Optional(Type.Number({ description: "Max results (default 10)" })),
      }),
      execute: async (_toolCallId, params) => {
        if (++queryCalls > MAX_QUERY_CALLS) return budgetExhausted("QUERY", MAX_QUERY_CALLS);
        const index = loadIndex();
        if (!index.chunks.length) return { content: [{ type: "text" as const, text: "pi-local-rag index is empty. Run rag_index first." }], details: undefined };
        const config = loadConfig();
        const results = await hybridSearch(params.query, index, params.limit ?? 10, config.ragAlpha);
        if (!results.length) return { content: [{ type: "text" as const, text: `No results for: ${params.query}` }], details: undefined };
        const text = JSON.stringify(results.map(r => ({
          file: r.chunk.file,
          lines: `${r.chunk.lineStart}-${r.chunk.lineEnd}`,
          tokens: r.chunk.tokens,
          scores: { bm25: r.bm25.toFixed(3), vector: r.vector.toFixed(3), hybrid: r.hybrid.toFixed(3) },
          preview: r.chunk.content.slice(0, 300),
        })), null, 2);
        return { content: [{ type: "text" as const, text }], details: undefined };
      },
    });

    pi.registerTool({
      name: "rag_status",
      label: "RAG status",
      description: "Show pi-local-rag index statistics: file count, chunk count, vector coverage, embedding model, RAG config.",
      parameters: Type.Object({}),
      execute: async (_toolCallId) => {
        const index = loadIndex();
        const config = loadConfig();
        const embeddedCount = countEmbeddedVectors();
        const text = JSON.stringify({
          files: Object.keys(index.files).length,
          chunks: index.chunks.length,
          vectorsEmbedded: embeddedCount,
          vectorCoverage: index.chunks.length ? `${Math.round(embeddedCount / index.chunks.length * 100)}%` : "0%",
          embeddingModel: index.embeddingModel ?? "none",
          totalTokens: index.chunks.reduce((s, c) => s + c.tokens, 0),
          lastBuild: index.lastBuild || "never",
          buildActive: isBuildActive(),
          buildKind: buildKind() ?? null,
          ragConfig: config,
          storagePath: getRagDir(),
          storageScope: getRagDir() === GLOBAL_RAG_DIR() ? "global" : "project",
        }, null, 2);
        return { content: [{ type: "text" as const, text }], details: undefined };
      },
    });

    pi.registerTool({
      name: "rag_corpus",
      label: "RAG corpus",
      description: "Describe what is indexed in the local pi-local-rag index (deterministic database read, no guessing). No args: compact overview — folder distribution + document titles. With terms=[...]: every indexed path containing any term (case-insensitive substring). Call this FIRST to decide whether the corpus can answer the request.",
      parameters: Type.Object({
        terms: Type.Optional(Type.Array(Type.String(), { description: "Keywords (1-8) to filter indexed paths by (case-insensitive substring); omit for the corpus overview" })),
      }),
      execute: async (_toolCallId, params) => {
        const index = loadIndex();
        const paths = Object.keys(index.files);
        if (!paths.length) return { content: [{ type: "text" as const, text: "Index is empty — no files indexed." }], details: undefined };

        // ── Filtered mode: every indexed path matching any term ──
        if (params.terms && params.terms.length) {
          const terms = params.terms.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2).slice(0, 8);
          if (!terms.length) return { content: [{ type: "text" as const, text: "Provide at least one term with 2+ characters." }], details: undefined };
          const matched = paths.filter((p) => {
            const lp = p.toLowerCase();
            return terms.some((t) => lp.includes(t));
          }).sort();
          const MAX = 50;
          const shown = matched.slice(0, MAX);
          const more = matched.length - shown.length;
          return { content: [{ type: "text" as const, text: `${matched.length} indexed file(s) matching [${terms.join(", ")}]:\n${shown.join("\n")}${more > 0 ? `\n… and ${more} more` : ""}` }], details: undefined };
        }

        // ── Overview mode: folder distribution + document titles ──
        const folderCount = new Map<string, number>();
        for (const p of paths) {
          // Last two directory components — the most discriminative folder key.
          const parts = p.split("/").filter(Boolean);
          const dir = parts.length > 1 ? parts.slice(-2).join("/") : "(root)";
          folderCount.set(dir, (folderCount.get(dir) ?? 0) + 1);
        }
        const folders = [...folderCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40);
        const docExts = new Set([".md", ".txt", ".rst", ".html", ".htm", ".mdx"]);
        const docTitles: string[] = [];
        const seen = new Set<string>();
        for (const p of paths.sort()) {
          const base = p.split("/").pop() ?? p;
          if (docExts.has(extname(base).toLowerCase()) && !seen.has(base)) {
            seen.add(base);
            docTitles.push(base);
            if (docTitles.length >= 80) break;
          }
        }
        const text =
          `${paths.length} indexed files.\n` +
          `Folders with the most indexed files (last two path components):\n` +
          folders.map(([d, n]) => `  ${n}\t${d}`).join("\n") +
          (folderCount.size > folders.length ? `\n  … and ${folderCount.size - folders.length} other folders` : "") +
          `\nDocument titles (first ${docTitles.length} of ${seen.size} distinct):\n` +
          docTitles.map((t) => `  ${t}`).join("\n");
        return { content: [{ type: "text" as const, text }], details: undefined };
      },
    });

    pi.registerTool({
      name: "rag_expand",
      label: "RAG expand",
      description: "Fetch surrounding context deterministically straight from an indexed file on disk. Give a file plus a line range (lines=[start,end], 1-based inclusive) and/or a keyword (term, first match becomes the anchor) and it returns that region with context — one cheap call for big context. STRUCTURAL: when the anchor falls inside a code function/class (or the file is a short example script) or inside a documentation section, the WHOLE enclosing block/section is returned (capped at 200 lines) — anchor with term=<an exact identifier/command/option name> and one call yields the complete function, signature or section, never a window cut mid-signature. Returns lines as 'N: text'. Capped at 400 lines / 20 KB.",
      parameters: Type.Object({
        file: Type.String({ description: "Absolute path of the file (from rag_query results)" }),
        lines: Type.Optional(Type.Array(Type.Number(), { description: "[startLine, endLine], 1-based inclusive" })),
        term: Type.Optional(Type.String({ description: "Keyword to locate first (case-sensitive substring); the match line becomes the anchor" })),
        context: Type.Optional(Type.Number({ description: "Context lines to add around the range/anchor (default 25, max 150)" })),
      }),
      execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
        if (++expandCalls > MAX_EXPAND_CALLS) return budgetExhausted("EXPAND", MAX_EXPAND_CALLS);
        // Path hygiene: strip a leading "@", resolve relative paths against cwd.
        const p = params.file.trim().replace(/^@/, "");
        const abs = isAbsolute(p) ? p : resolve(ctx.cwd, p);
        if (!existsSync(abs)) return { content: [{ type: "text" as const, text: `File not found: ${abs}` }], details: undefined };
        let raw: string;
        try {
          raw = readFileSync(abs, "utf-8");
        } catch (err) {
          return { content: [{ type: "text" as const, text: `Read failed for ${abs}: ${err instanceof Error ? err.message : String(err)}` }], details: undefined };
        }
        const allLines = raw.split(/\r?\n/);
        const n = allLines.length;
        const ctxLines = Math.max(0, Math.min(150, Math.round(params.context ?? 25)));

        let start = 1, end = 1;
        let anchorNote = "";
        if (params.lines && params.lines.length === 2) {
          start = Math.max(1, Math.min(n, Math.round(params.lines[0])));
          end = Math.max(start, Math.min(n, Math.round(params.lines[1])));
        } else if (params.term) {
          const term = params.term;
          const idx = allLines.findIndex((l) => l.includes(term));
          if (idx < 0) return { content: [{ type: "text" as const, text: `Term not found in ${abs}: "${term}"` }], details: undefined };
          start = end = idx + 1;
          anchorNote = ` (anchor: term "${term}" at line ${idx + 1})`;
        } else {
          return { content: [{ type: "text" as const, text: "Provide 'lines' ([startLine, endLine], 1-based inclusive) and/or 'term' (keyword to locate first)." }], details: undefined };
        }

        // Structural expansion: when the anchor sits inside a code block or a
        // documentation section, return the WHOLE enclosing block/section
        // (capped) instead of a padded window — one call yields a full
        // function/signature/section. Applied only when the requested range
        // is small enough to be fully contained in the structural region.
        let structuralKind = "";
        const ext = extname(abs).toLowerCase();
        if (end - start + 1 <= STRUCTURAL_BLOCK_CAP) {
          const region = structuralRegion(allLines, ext, start);
          if (region && region.start <= start && end <= region.end) {
            start = region.start;
            end = region.end;
            structuralKind = region.kind;
          }
        }

        // Expand around the anchor, then cap to a window centered on it.
        // A structural region is already complete — no extra context padding.
        const MAX_LINES = 400;
        const pad = structuralKind ? 0 : ctxLines;
        let s = Math.max(1, start - pad);
        let e = Math.min(n, end + pad);
        if (structuralKind) anchorNote += ` [structural: ${structuralKind}]`;
        if (e - s + 1 > MAX_LINES) {
          const center = Math.round((start + end) / 2);
          s = Math.max(1, center - Math.floor(MAX_LINES / 2));
          e = Math.min(n, s + MAX_LINES - 1);
        }
        let region = allLines.slice(s - 1, e).map((l, i) => `${s + i}: ${l}`);
        const header = `${abs} lines ${s}-${e}${anchorNote}\n`;
        const MAX_BYTES = 20 * 1024;
        let text = header + region.join("\n");
        while (region.length > 1 && Buffer.byteLength(text, "utf-8") > MAX_BYTES) {
          region.pop();
          text = header + region.join("\n");
        }
        if (Buffer.byteLength(text, "utf-8") > MAX_BYTES) {
          text += `\n[Output truncated to ${MAX_BYTES / 1024} KB — narrow the range]`;
        }
        return { content: [{ type: "text" as const, text }], details: undefined };
      },
    });
  }
}
