/**
 * ragTerminal — THE single gate between pi-local-rag diagnostics and the terminal.
 *
 * In an interactive TUI session the harness owns the WHOLE screen; ANY raw
 * `process.stderr.write` / `console.*` from an extension lands IN THE MIDDLE
 * OF THE PROMPT SPACE (machine rule: "extension output must go to the FOOTER,
 * never raw stderr"). The corruption is timing-visible: a line painted while
 * the editor sits idle — e.g. right after an ESC-aborted subagent run (hook
 * outcome lines, okf-creation skip notes, the background-refresh rows) — stays
 * stranded between the transcript and the prompt box; only the next full
 * redraw clears it.
 *
 * Call-site contract (keeps print/headless behavior byte-identical):
 *   - mode "tui"   → NEVER raw stderr.
 *       ragEcho(...)  reports through ctx.ui.notify — the SAME placement the
 *                      OKF notifications use, so every RAG notice lands where
 *                      the user already expects it;
 *       ragQuiet(...) stays SILENT — use it when a paired notify/setStatus
 *                      already renders this exact outcome (double-reporting
 *                      would toast twice).
 *   - any other mode ("print" | "rpc" | "json" — no TUI to corrupt) → raw
 *     stderr exactly as before.
 *
 * `noteRagTerminal(ctx)` records {mode, ui} from ctx-bearing entry points
 * (before_agent_start, /rag, rag_index, startStaleRefresh) so ctx-less helpers
 * deep in the call graph (chunking OCR notes, pdfjs log filter, the detached
 * okf ledger writer) can still route correctly. All ui use is guarded: a stale
 * ctx after session replacement throws — the line is dropped, NEVER re-routed
 * to stderr (the very corruption this module exists to prevent).
 */

/** pi's notify levels (ExtensionUIContext.notify). */
type RagNotifyLevel = "info" | "warning" | "error";

/** Structural view of pi's ExtensionContext — only mode + ui.notify are needed. */
export interface RagTerminalCtx {
  mode?: string;
  ui?: { notify?: (message: string, type?: RagNotifyLevel) => void };
}

let recordedMode: string | undefined;
let recordedUi: RagTerminalCtx["ui"];

/** Record {mode, ui} from any ctx-bearing entry point. Latest non-empty wins. */
export function noteRagTerminal(ctx: RagTerminalCtx | undefined): void {
  if (!ctx) return;
  if (ctx.mode) recordedMode = ctx.mode;
  if (ctx.ui) recordedUi = ctx.ui;
}

/** True when raw terminal output must be suppressed (interactive TUI owns the screen). */
export function ragTuiActive(ctx?: RagTerminalCtx): boolean {
  return (ctx?.mode ?? recordedMode) === "tui";
}

function writeStderr(message: string): void {
  try {
    process.stderr.write(`\r\x1b[2K${message}\n`);
  } catch {
    /* logging must never throw */
  }
}

/**
 * Report a diagnostic in the correct channel for the current mode:
 * TUI → levelled toast (footer/report channel), everything else → stderr.
 */
export function ragEcho(
  ctx: RagTerminalCtx | undefined,
  message: string,
  level: RagNotifyLevel = "info",
): void {
  const mode = ctx?.mode ?? recordedMode;
  const ui = ctx?.ui ?? recordedUi;
  if (mode !== "tui") {
    writeStderr(message);
    return;
  }
  if (!ui?.notify) return; // TUI active but no usable UI handle yet → drop, NEVER raw-write
  try {
    ui.notify(message, level);
  } catch {
    /* stale ctx after session replacement/reload → drop (never re-route to stderr) */
  }
}

/**
 * Print-mode-only diagnostic: silent in the TUI because a paired
 * notify/setStatus already renders the same outcome there.
 */
export function ragQuiet(ctx: RagTerminalCtx | undefined, message: string): void {
  const mode = ctx?.mode ?? recordedMode;
  if (mode === "tui") return;
  writeStderr(message);
}