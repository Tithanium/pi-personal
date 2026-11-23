/**
 * probe-escape-encodings.mjs — WHAT DOES AN ESCAPE PRESS LOOK LIKE?
 *
 * pi 1.5.0 pushes `\x1b[>Nu\x1b[?u` + `\x1b[c` at startup and then either
 * ACTIVATES the kitty keyboard protocol (terminal answered `\x1b[?<flags>u`
 * with flags != 0) or enables xterm MODIFY-OTHER-KEYS (`\x1b[>4;2m`). Both
 * change the byte sequence an Escape press produces, so the RAG listener's
 * old `data === "\u001b"` test can miss it entirely.
 *
 * This probe asks the SAME matcher the harness uses (pi-tui matchesKey) which
 * of the known encodings count as "escape" — no terminal, no TUI, no network.
 */
const PI_TUI = "file:///C:/Users/connessn/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js";
const { matchesKey, isKeyRelease, parseKey } = await import(PI_TUI);

const cases = [
  ["plain ESC byte (legacy / large-KEY path)", "\u001b"],
  ["kitty press, no modifiers", "\u001b[27u"],
  ["kitty press with kitty flags", "\u001b[27;1u"],
  ["kitty key RELEASE (press then let go)", "\u001b[27;1:3u"],
  ["kitty repeat event", "\u001b[27;1:2u"],
  ["modifyOtherKeys ESC", "\u001b[27;1;27~"],
  ["control: arrow up", "\u001b[A"],
  ["control: ctrl+up (panel scroll)", "\u001b[1;5A"],
  ["control: plain char", "x"],
  ["control: ctrl+O", "\x0f"],
];

let mismatches = 0;
for (const [name, data] of cases) {
  let matched, release, parsed;
  try {
    matched = matchesKey(data, "escape");
  } catch (e) {
    matched = "THROW: " + e.message;
  }
  try {
    release = isKeyRelease(data);
  } catch {
    release = "n/a";
  }
  try {
    parsed = parseKey(data);
  } catch {
    parsed = "n/a";
  }
  console.log(
    `${String(matched).padEnd(6)} release=${String(release).padEnd(6)} ${JSON.stringify(data).padEnd(22)} ${name}   parseKey=${JSON.stringify(parsed)}`,
  );
}

// The contract this fix relies on: every genuine Escape encoding matches,
// and no control sequence that must keep working does.
const genuine = cases.slice(0, 6).map(([, d]) => d);
const controls = cases.slice(6).map(([, d]) => d);
for (const d of genuine) {
  if (matchesKey(d, "escape") !== true) {
    console.log(`MISMATCH genuine escape not matched: ${JSON.stringify(d)}`);
    mismatches++;
  }
}
for (const d of controls) {
  if (matchesKey(d, "escape") === true) {
    console.log(`MISMATCH control sequence wrongly claimed as escape: ${JSON.stringify(d)}`);
    mismatches++;
  }
}

console.log(`\n${mismatches === 0 ? "PASS" : "FAIL"}: ${cases.length} encodings probed, ${mismatches} mismatch(es)`);
process.exit(mismatches ? 1 : 0);
