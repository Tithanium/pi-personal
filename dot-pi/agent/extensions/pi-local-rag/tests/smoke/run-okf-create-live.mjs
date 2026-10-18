#!/usr/bin/env node
/**
 * run-okf-create-live.mjs — LIVE proof for the detached okf-creation writer
 * (okfCreation.ts startDetachedOkfCreation). Companion of
 * run-okf-agent-live.mjs: existsSync-gated on config+CLI only (NOT on bundle
 * presence — the writer must degrade honestly without bundles too).
 *
 * What it proves, in order:
 *   1. SYNC RETURN: the call to startDetachedOkfCreation with a canned ~3 KB
 *      payload (rich in file:line cites) + the LIVE trackedPaths returns in
 *      TOTAL < 500 ms — the fire-and-forget contract (the hook never waits);
 *   2. the `start` ledger row is appended BEFORE the call returns (append
 *      before spawn is visible synchronously);
 *   3. a COMPLETION row for the payload's sha256 lands in the ledger within
 *      180 s (ok true/false both accepted — a crashed/timed-out child still
 *      produces its `ok:false` row through the `.catch`, no test crash);
 *   4. row consistency: ok === true ⇒ agentEnd === true (the child task
 *      really reached agent_end);
 *   5. if the child reports ok: files changed under some `okf/` are COUNTED
 *      and printed — bundles live OUTSIDE this repo (Doc_tech_fedoo /
 *      Doc_tech_ANSYS) and are the feature's own target, so they are NEVER
 *      reverted here (git-restore is NOT ours); an honest NO-OP (0 changes,
 *      note "done NO-OP") is fully accepted. Gate = ledger row + no crash.
 *
 * Store isolation (decided, documented): the writer ledger lives in
 * getRagDir(), so this test pins $PI_RAG_DIR to a temp dir — live config
 * (read via fs, READ-ONLY) supplies the real trackedPaths, the live
 * ~/.pi/rag ledger is never written by the test and the 30 min throttle of
 * production enrichment is not perturbed. PI_CLI_PATH pinned like every
 * sibling live test.
 *
 * Usage:  node tests/smoke/run-okf-create-live.mjs     (from the extension root)
 * Exit 0 = every executed check passed (SKIP lines are not failures).
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Pin the global pi the main session runs (runner convention).
const cli = join(homedir(), "AppData", "Roaming", "npm", "node_modules",
  "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
if (!process.env.PI_CLI_PATH && existsSync(cli)) process.env.PI_CLI_PATH = cli;
const cliReady = existsSync(process.env.PI_CLI_PATH ?? cli);

// READ-ONLY live config → real trackedPaths + the live settings-default model.
const RAG_CONFIG = join(homedir(), ".pi", "rag", "config.json");
let trackedPaths = [];
let settingsModel = undefined;
try {
  const live = JSON.parse(readFileSync(RAG_CONFIG, "utf-8").replace(/^\uFEFF/, ""));
  trackedPaths = Array.isArray(live.trackedPaths) ? live.trackedPaths : [];
} catch { /* gated below */ }
try {
  const settings = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "settings.json"), "utf-8").replace(/^\uFEFF/, ""));
  if (settings.defaultProvider && settings.defaultModel) {
    settingsModel = { provider: settings.defaultProvider, id: settings.defaultModel };
  }
} catch { /* resolveGrepModel falls back to GREP_MODEL */ }

// Store isolation: ledger + config I/O of the writer go to a temp dir, the
// live ~/.pi/rag stays untouched (documented above).
const STORE = mkdtempSync(join(tmpdir(), "pi-rag-okf-create-live-"));
process.env.PI_RAG_DIR = STORE;
const LEDGER = join(STORE, "okf-creation.jsonl");

const { startDetachedOkfCreation } = await import("../../okfCreation.ts");

// ── result lines ─────────────────────────────────────────────────────────────
const results = [];
let failed = 0;
const check = (name, pass, detail) => {
  const line = `${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`;
  console.log(line);
  results.push(line);
  if (!pass) failed += 1;
};
const skip = (name, why) => {
  const line = `SKIP  ${name} — ${why}`;
  console.log(line);
  results.push(line);
};

// ── canned payload: ~3 KB, rich in file:line cites (well over the 800 B /
//    5-cite floors of shouldRunOkfCreation) ──────────────────────────────────
const citeLines = Array.from({ length: 14 }, (_, i) =>
  `- finding ${i + 1}: extensions/pi-local-rag/config.ts:${131 + i} shows the dispatch schema key ragOkfCreation defaulting to true before the whitelist read`).join("\n");
const payload = [
  "## okf-creation live-test findings (canned — fixture text, never a production payload)",
  "",
  citeLines,
  "",
  "Observation: the grep & expand arm hands its payload to a detached writer child",
  "that must never delay the parent turn; every gate check is a pure function of",
  "(profile, ok, payload) plus the best-effort ledger read in the store dir.",
  "Detail filler to push the byte length clearly past the floor: ".repeat(30),
].join("\n");
const PAYLOAD_SHA = createHash("sha256").update(payload, "utf-8").digest("hex");
const PAYLOAD_BYTES = Buffer.byteLength(payload, "utf-8");

console.log(`SYNC PROOF + LIVE SPAWN — payload ${PAYLOAD_BYTES} B · sha ${PAYLOAD_SHA.slice(0, 12)}…`);
console.log(`  ledger=${LEDGER}`);
console.log(`  cliReady=${cliReady}  PI_CLI_PATH=${process.env.PI_CLI_PATH ?? "(unset)"}`);
console.log(`  trackedPaths=${trackedPaths.length}  model=${settingsModel ? `${settingsModel.provider}/${settingsModel.id}` : "(GREP_MODEL fallback)"}`);
console.log(`  TEST WINDOW start=${new Date().toISOString()}`);

const ctx = {
  model: settingsModel,
  modelRegistry: { getAvailable: () => (settingsModel ? [settingsModel] : []) },
};

// ── 1. SYNC RETURN — the whole call must come back in < 500 ms ──────────────
const TEST_START_MS = Date.now();
const callStart = process.hrtime.bigint();
try {
  startDetachedOkfCreation({
    prompt: "live okf-creation proof run (canned fixture)",
    payload,
    trackedPaths,
    profile: "all-grep-full",
    ctx,
    ok: true,
  });
} catch (err) {
  check("sync: startDetachedOkfCreation throws NOTHING into the caller", false, String(err));
}
const callMs = Number(process.hrtime.bigint() - callStart) / 1e6;
check(`sync: total call wall < 500 ms (prompt returned immediately — ${callMs.toFixed(1)} ms)`,
  callMs < 500, `${callMs.toFixed(1)} ms`);

// ── 2. the `start` row must already be on disk (appended BEFORE spawn) ──────
const readLedger = () => {
  try {
    return readFileSync(LEDGER, "utf-8")
      .split("\n").filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
};
const startRow = readLedger().find((r) => r.hash === PAYLOAD_SHA && r.note === "start");
check("ledger: `start` row appended synchronously (before spawn, before the call returned)",
  Boolean(startRow), startRow ? JSON.stringify(startRow) : `no row in ${LEDGER}`);

// ── 3. POLLED completion row ≤ 180 s ────────────────────────────────────────
if (!cliReady) {
  skip("poll completion row (≤ 180 s)", "PI_CLI_PATH unresolved — no child could spawn (existsSync gate)");
} else if (!trackedPaths.length) {
  skip("poll completion row (≤ 180 s)", `no trackedPaths in ${RAG_CONFIG} (existsSync gate)`);
} else {
  const DEADLINE_MS = 180_000;
  const t0 = Date.now();
  let done = null;
  while (Date.now() - t0 < DEADLINE_MS && !done) {
    done = readLedger().find((r) => r.hash === PAYLOAD_SHA && r.note !== "start") ?? null;
    if (!done) await new Promise((r) => setTimeout(r, 2_000));
  }
  check(`ledger: completion row within 180 s (ok=${done?.ok ?? "?"}, note=${JSON.stringify(done?.note ?? "")}, wallMs=${done?.wallMs ?? "?"})`,
    Boolean(done), done ? JSON.stringify(done) : `none after ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  if (done) {
    // Consistency: a successful writer child ended at agent_end.
    check("child: ok === true ⇒ agentEnd === true (the task reached agent_end)",
      done.ok !== true || done.agentEnd === true, JSON.stringify({ ok: done.ok, agentEnd: done.agentEnd }));

    // ── 4/5. bundle effect — COUNT ONLY, never revert (bundles are outside
    //    this repo and are the feature's own target; an honest NO-OP passes). ──
    if (done.ok) {
      const cut = TEST_START_MS;
      let changed = 0;
      const scanned = [];
      for (const root of trackedPaths) {
        const bundle = join(root, "okf");
        if (!existsSync(bundle)) continue;
        scanned.push(bundle);
        const stack = [bundle];
        while (stack.length) {
          const dir = stack.pop();
          for (const e of readdirSync(dir, { withFileTypes: true })) {
            const fp = join(dir, e.name);
            if (e.isDirectory()) stack.push(fp);
            else if (statSync(fp).mtimeMs > cut) { changed += 1; console.log(`  changed: ${fp}`); }
          }
        }
      }
      console.log(`  bundle scan: ${scanned.length} bundle(s), ${changed} file(s) newer than the test start —${changed ? " reported above (NO revert: outside this repo)" : " honest NO-OP accepted"}`);
    } else {
      console.log(`  child reported ok=false (accepted by the ok true/false contract): ${done.note}`);
    }
  }
}

// ── report ──────────────────────────────────────────────────────────────────
rmSync(STORE, { recursive: true, force: true }); // temp store (ledger evidence already printed above)
console.log("\n=== okf-creation LIVE (sync proof + detached child) ===");
console.log(results.join("\n"));
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);