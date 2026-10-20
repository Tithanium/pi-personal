// Probe: ragTerminal channel routing (the TUI mid-prompt corruption fix).
// Run: node tests/smoke/tmp-ragterminal-probe.mjs  → prints PASS lines, exit 0.
import { noteRagTerminal, ragEcho, ragQuiet, ragTuiActive } from "../../ragTerminal.ts";

let failures = 0;
const check = (name, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
  if (!cond) failures++;
};

// capture raw stderr
const chunks = [];
const origWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (s, ...rest) => { chunks.push(String(s)); return true; };
const stderrAll = () => chunks.join("");
const reset = () => { chunks.length = 0; };

// 1) print mode → stderr (byte-identical channel)
reset();
ragEcho({ mode: "print" }, "[rag] hello-print", "warning");
check("print echo -> stderr", stderrAll().includes("[rag] hello-print") && stderrAll().includes("\r\x1b[2K"));
reset();
ragQuiet({ mode: "print" }, "[rag] quiet-print");
check("print quiet -> stderr", stderrAll().includes("[rag] quiet-print"));

// 2) tui mode → toast, NO stderr
reset();
const toasts = [];
ragEcho({ mode: "tui", ui: { notify: (m, lvl) => toasts.push([m, lvl]) } }, "[rag] hello-tui", "error");
check("tui echo -> notify", toasts.length === 1 && toasts[0][0] === "[rag] hello-tui" && toasts[0][1] === "error");
check("tui echo -> NO stderr", stderrAll().length === 0);
reset();
ragQuiet({ mode: "tui", ui: { notify: () => toasts.push(["SHOULD-NOT", ""]) } }, "[rag] quiet-tui");
check("tui quiet -> silent (no stderr, no toast)", stderrAll().length === 0 && toasts.length === 1);

// 3) tui WITHOUT a ui handle → dropped, never raw-written
reset();
ragEcho({ mode: "tui" }, "[rag] no-ui", "warning");
check("tui no-ui -> dropped (no stderr)", stderrAll().length === 0);

// 4) recorded ctx (ctx-less helper deep in the call graph)
reset();
toasts.length = 0;
noteRagTerminal({ mode: "tui", ui: { notify: (m, lvl) => toasts.push([m, lvl]) } });
ragEcho(undefined, "[rag] recorded-echo", "info");
ragQuiet(undefined, "[rag] recorded-quiet");
check("recorded tui ctx routes ctx-less echo -> notify", toasts.length === 1 && toasts[0][0] === "[rag] recorded-echo");
check("recorded tui ctx silences ctx-less quiet", stderrAll().length === 0);
check("ragTuiActive() reflects recorded mode", ragTuiActive() === true);

// 5) stale ctx notify THROWING → swallowed, not re-routed to stderr
reset();
ragEcho({ mode: "tui", ui: { notify: () => { throw new Error("ctx is stale"); } } }, "[rag] stale", "info");
check("stale notify throw swallowed, no stderr", stderrAll().length === 0);

process.stderr.write = origWrite;
if (failures === 0) console.log("\nALL PASS");
else { console.log(`\n${failures} FAIL`); process.exit(1); }