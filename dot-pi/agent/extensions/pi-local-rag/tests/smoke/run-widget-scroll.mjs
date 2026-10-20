/**
 * run-widget-scroll.mjs — GATE for the ctrl+arrow scroll of the RAG live
 * widget panel (the "the lines shown are static" cosmetic ask).
 *
 * Drives the REAL onTerminalInput handler registered by runVisibleSubagent
 * with the real byte sequences and checks that:
 *   1. the panel renders a BOUNDED window + its offset/max hint row
 *   2. ctrl+DOWN while content overflows -> {consume:true} AND the window moves
 *   3. ctrl+DOWN on the last page        -> undefined (falls through: the
 *      transcript still owns the key at the edge, I4-style pass-through)
 *   4. ctrl+UP moves back and, at the top edge, falls through too
 *   5. unbound keys / plain bytes        -> undefined (untouched)
 *
 * The user's ~/.pi/agent/keybindings.json (ctrl+up/ctrl+down -> altScreen
 * page scroll) is installed here with setUserBindings — the SAME mechanism
 * the interactive session uses (interactive-mode.js:397 setKeybindings(this
 * .keybindings), core/keybindings.js KeybindingsManager.loadFromFile), which
 * is why the headless default pageUp/pageDown keys are NOT expected to match.
 */
if (!process.env.PI_CLI_PATH) {
  const cli = "C:/Users/connessn/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
  const { existsSync } = await import("node:fs");
  if (existsSync(cli)) process.env.PI_CLI_PATH = cli;
}
// Pin the terminal height so windowRows() = rows - 14 = 10 deterministically.
try {
  Object.defineProperty(process.stdout, "rows", { value: 24, configurable: true });
} catch (e) {
  console.log("note: cannot pin stdout.rows:", e.message);
}

const { runVisibleSubagent } = await import("../../subprocessSmoke.ts");
// The expanded branch uses getMarkdownTheme() -> pi's real Theme must exist,
// initialized on the SAME module instance subprocessSmoke loads
// (same setup as run-live-display.mjs:113).
const pc = await import("@earendil-works/pi-coding-agent");
pc.initTheme("dark");
// Same instance pi-tui global that interactive-mode installs at session start.
const { getKeybindings } = await import("@earendil-works/pi-tui");
getKeybindings().setUserBindings({
  "tui.altScreen.pageUp": ["ctrl+up"],
  "tui.altScreen.pageDown": ["ctrl+down"],
  "tui.altScreen.previousPrompt": ["ctrl+shift+up"],
  "tui.altScreen.nextPrompt": ["ctrl+shift+down"],
});

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  cond ? pass++ : fail++;
};
const offsetOf = (text) => {
  const m = /· (\d+)\/(\d+) ·/.exec(text);
  return m ? { at: Number(m[1]), max: Number(m[2]) } : null;
};

const theme = { fg: (_c, t) => String(t ?? ""), bold: (t) => String(t ?? "") };
let latestFactory = null;
let inputHandler = null;
const ctx = {
  mode: "tui",
  ui: {
    setWidget: (_k, v) => { if (typeof v === "function") latestFactory = v; },
    setStatus: () => {},
    notify: () => {},
    getToolsExpanded: () => true, // judge the EXPANDED panel (the scroll target)
    onTerminalInput: (h) => { inputHandler = h; return () => {}; },
  },
};
const evalWidget = () => latestFactory(null, theme).render(110).join("\n");

const run = await runVisibleSubagent({
  prompt: "Read C:/Users/connessn/.pi/agent/extensions/pi-local-rag/goal.md and give its first heading.",
  ctx,
  timeoutMs: 90_000,
  label: "rag-scroll-probe",
  agent: {
    systemPrompt: "Use the read tool exactly once on the file named in the task, then answer with its first heading.",
    tools: ["read"],
    model: "alan/qwen-3.8-27b",
    filePath: "",
  },
  taskBody:
    "Read the file C:/Users/connessn/.pi/agent/extensions/pi-local-rag/goal.md with the read tool and reply with only its first markdown heading.",
  appendFrame: () => {},
});

check("run completed", run.ok === true, `wall=${run.wallMs}ms`);
check("input handler registered", typeof inputHandler === "function");

const before = evalWidget();
const b = offsetOf(before);
check("panel is windowed (offset/max hint row present)", b !== null, JSON.stringify(b));
if (!b) { console.log("=== widget ===\n" + before); process.exit(1); }

// 1) ctrl+DOWN moves the window forward and is CONSUMED while it moves
const first = inputHandler("\u001b[1;5B");
const after1 = evalWidget();
const a1 = offsetOf(after1);
check("ctrl+DOWN consumed while scrolling", first?.consume === true, JSON.stringify(first));
check("window moved forward", a1 && a1.at > b.at, `offset ${b.at} -> ${a1?.at} (max ${b.max})`);
check("widget text actually differs (new lines visible)", after1 !== before);

// 2) keep pressing DOWN: monotonic walk to the LAST page, the next press must
// fall through (transcript keeps ownership of the key at the edge)
let cur = a1, presses = 1, edgeDown = null;
while (presses < b.max + 3 && cur.at < cur.max) {
  const r = inputHandler("\u001b[1;5B");
  if (!r || r.consume !== true) { edgeDown = r; break; }
  const o = offsetOf(evalWidget());
  if (o.at <= cur.at) break; // must advance every consumed press
  cur = o; presses++;
}
if (cur.at === cur.max) edgeDown = inputHandler("\u001b[1;5B");
check("walked to the last page", cur.at === cur.max, `at=${cur.at} max=${cur.max} presses=${presses}`);
check("ctrl+DOWN at the BOTTOM edge falls through (transcript keeps its key)", edgeDown === undefined, JSON.stringify(edgeDown));

// 3) ctrl+UP moves back; at the TOP edge it falls through as well
const up1 = inputHandler("\u001b[1;5A");
const back = offsetOf(evalWidget());
check("ctrl+UP consumed moving back", up1?.consume === true && back.at < cur.at, `offset ${cur.at} -> ${back.at}`);
let curU = back, edgeUp = null;
while (curU.at > 0) {
  const r = inputHandler("\u001b[1;5A");
  if (!r || r.consume !== true) { edgeUp = r; break; }
  const o = offsetOf(evalWidget());
  if (o.at >= curU.at) break;
  curU = o;
}
if (curU.at === 0) edgeUp = inputHandler("\u001b[1;5A");
check("ctrl+UP walked back to the top", curU.at === 0, `at=${curU.at}`);
check("ctrl+UP at the TOP edge falls through", edgeUp === undefined, JSON.stringify(edgeUp));

// 4) unbound / plain keys pass through untouched
check("plain char passes through", inputHandler("x") === undefined);
check("ctrl+O byte still passes through (I4 contract)", inputHandler("\x0f") === undefined);
check("default pageUp key now unbound (user keybindings.json replaces it)", inputHandler("\u001b[5~") === undefined);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);