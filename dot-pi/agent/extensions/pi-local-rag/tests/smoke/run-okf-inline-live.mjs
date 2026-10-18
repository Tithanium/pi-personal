#!/usr/bin/env node
/**
 * run-okf-inline-live.mjs — LIVE spawn proof for the `okf-inline` injection
 * option (appended 2026-10-17). This is the test the user asked for:
 * "test that it properly INJECTS the okf resources (not only path to read)".
 *
 * What it does (one real child spawn — costs tokens, like run-grep-live.mjs):
 *   1. reads the LIVE tracked paths (config.ts loadConfig — read-only),
 *   2. picks the in-suite question `fedoo_stresseq_nlgeom` (fallback: the
 *      first in-topic question of tests/ab2/questions.json),
 *   3. plans the run exactly like the hook does (planOkfRun) — no plan →
 *      graceful SKIP, exit 0,
 *   4. builds the VARIANT system prompt (buildOkfInlineSystemPrompt) and
 *      spawns the child through the production transport
 *      (spawnRagSubagent: --mode json -p --no-session --tools read,grep,find,ls
 *      --append-system-prompt, thinking off, payload = final message),
 *   5. asserts the payload contract:
 *      - run finished ok, payload is NOT "UNRELATED";
 *      - line 1 = the exact freshness header (`OKF bundles: ...`);
 *      - content-rich (>= 1500 chars) and within a sane ceiling;
 *      - AT LEAST 3 payload lines are VERBATIM lines of the bundle files
 *        (normalized: trimmed, blockquote `> ` stripped, >= 45 chars) —
 *        i.e. the resource TEXT was embedded, not only file:line pointers;
 *      - at least one fenced or blockquoted extract marker + >= 1 file:line
 *        cite (content AND pointer, per the INLINING CONTRACT).
 *
 * Exit 0 = ALL PASS (or graceful SKIP when bundles/suite are absent).
 * Usage:  node tests/smoke/run-okf-inline-live.mjs
 */
import { readFileSync, readdirSync, statSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Pin the global pi the main session runs (runner convention) — needed to
// resolve getAgentDir() for agents/*.md and to spawn the SAME cli the main
// session uses.
const cli = join(homedir(), "AppData", "Roaming", "npm", "node_modules",
  "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
if (!process.env.PI_CLI_PATH && existsSync(cli)) process.env.PI_CLI_PATH = cli;

// ══ GATE (consolidation 2026-10-18) ══════════════════════════════════════
// The `okf-inline` profile + its builder buildOkfInlineSystemPrompt were
// REMOVED (RAG_PROFILES / OKF_VARIANTS now hold only okf-wiki / okf-agent and
// the router renders the WIKI pipe on a matched plan). This live proof targets
// a deleted profile, so it can never run again: it exits 0 as a documented
// SKIP. Real coverage moved to run-okf-agent-live.mjs (fallback relay +
// UNRELATED void + wiki-first matched branch) and run-okf-subprocess.mjs
// (wiki prompt contract, registry, router source pins).
console.log("SKIP  okf-inline LIVE proof — profile removed (consolidation 2026-10-18); " +
  "wiki-first router coverage lives in run-okf-agent-live.mjs + run-okf-subprocess.mjs");
process.exit(0);

// ── everything below is UNREACHABLE (see the GATE block above) — kept intact
// as the historical record of the okf-inline proof. The LIVE config read stays
// read-only and never pins PI_RAG_DIR: it proves the real tracked-bundle path
// works and never writes the config.
const { loadConfig } = await import("../../config.ts");
const {
  OKF_TOOLS, OKF_VARIANTS,
  planOkfRun, buildOkfFreshnessHeader, buildOkfInlineSystemPrompt,
  buildOkfTask, isOkfUnrelated,
} = await import("../../subprocessOkf.ts");
const { allocateRagTmpFile, spawnRagSubagent } = await import("../../spawnRagSubagent.ts");

const results = [];
let failed = 0;
const check = (name, pass, detail) => {
  results.push(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!pass) failed += 1;
};

// ── 1. suite question (the calibrated in-topic one) ─────────────────────────
const suitePath = new URL("../ab2/questions.json", import.meta.url);
if (!existsSync(suitePath)) {
  console.log("SKIP  okf-inline LIVE proof — tests/ab2/questions.json absent");
  process.exit(0);
}
const suite = JSON.parse(readFileSync(suitePath, "utf-8"));
const question = (suite.questions ?? []).find((q) => q.id === "fedoo_stresseq_nlgeom")
  ?? (suite.questions ?? []).find((q) => q.corpus !== "unrelated");
if (!question) {
  console.log("SKIP  okf-inline LIVE proof — no in-topic suite question");
  process.exit(0);
}

// ── 2. plan against the REAL bundles (same pre-spawn path as the hook) ──────
const config = loadConfig();
const plan = planOkfRun(config.trackedPaths, question.text);
if (plan.kind !== "run") {
  console.log(`SKIP  okf-inline LIVE proof — plan=${plan.kind} (${plan.note})`);
  process.exit(0);
}

const bundles = plan.secondary ? [plan.dominant, plan.secondary] : [plan.dominant];
const header = buildOkfFreshnessHeader(bundles);
console.log(`QUESTION id=${question.id}  dominant=${plan.dominant}${plan.secondary ? `  secondary=${plan.secondary}` : ""}`);

// ── 3. verbatim SOURCE line set of the selected bundles (the oracle) ────────
const sourceLines = new Set();
const collect = (dir) => {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  entries.sort();
  for (const e of entries) {
    const full = join(dir, e);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) { collect(full); continue; }
    if (!e.toLowerCase().endsWith(".md")) continue;
    let text;
    try { text = readFileSync(full, "utf-8"); } catch { continue; }
    for (const raw of text.split(/\r?\n/)) {
      const t = raw.trim();
      if (t.length >= 45) sourceLines.add(t);
    }
  }
};
for (const b of bundles) collect(b);
console.log(`ORACLE source lines (>= 45 chars): ${sourceLines.size}`);

// ── 4. the LIVE spawn (production transport, variant prompt) ────────────────
const systemPrompt = buildOkfInlineSystemPrompt(plan, header);
const agent = {
  systemPrompt,
  tools: OKF_TOOLS,
  model: undefined,          // the box's default model (as in production fallback)
  thinkingLevel: "off",      // cheapest/fastest — the CONTRACT, not reasoning, is under test
  filePath: "",
};
const tmpPath = allocateRagTmpFile();
const t0 = Date.now();
console.log(`SPAWNING child (tools=${OKF_TOOLS.join(",")}, cap=${OKF_VARIANTS["okf-inline"].payloadMaxBytes} B) ...`);
let run;
try {
  run = await spawnRagSubagent({
    prompt: question.text,
    tmpPath,
    timeoutMs: 600_000,       // generous: bundle reading over many files
    stallMs: 180_000,
    agent,
    taskBody: buildOkfTask(question.text),
  });
} finally {
  try { unlinkSync(tmpPath); } catch { /* tmp aiodelete best-effort */ }
}
const wall = Date.now() - t0;

// ── 5. assertions ───────────────────────────────────────────────────────────
check("live: child finished ok (agent_end, no error)",
  run.ok === true && !run.timedOut,
  `wall=${wall} ms ok=${run.ok} timedOut=${run.timedOut} exit=${run.exitCode}` +
  (!run.ok && run.errorMessage ? ` err=${run.errorMessage}` : "") +
  (run.stderr ? ` stderrTail=${JSON.stringify(run.stderr.slice(-500))}` : ""));

const payload = run.finalText ?? "";
if (!run.ok) {
  for (const r of results) console.log(r);
  console.log(`\n${failed} CHECK(S) FAILED`);
  process.exit(1);
}

check("live: payload is NOT the UNRELATED void edge (in-topic question)",
  payload.trim().length > 0 && !isOkfUnrelated(payload),
  JSON.stringify(payload.slice(0, 80)));

check("live: line 1 = the exact freshness header",
  payload.split(/\r?\n/)[0].startsWith("OKF bundles:") &&
  payload.includes(header),
  JSON.stringify(payload.slice(0, 120)));

const bytes = Buffer.byteLength(payload, "utf-8");
check("live: content-rich payload (>= 1500 chars) under a sane ceiling (< 48 KB)",
  payload.length >= 1500 && bytes < 48 * 1024,
  `chars=${payload.length} bytes=${bytes}`);

// THE core assertion — RESOURCE TEXT present, not only pointers:
// normalize payload lines (trim, peel blockquote markers) and count EXACT
// matches against the bundle oracle lines.
const normalize = (line) => {
  let s = line.trim();
  while (s.startsWith(">")) s = s.slice(1).trim();
  return s;
};
const matches = [];
for (const raw of payload.split(/\r?\n/)) {
  const n = normalize(raw);
  if (n.length >= 45 && sourceLines.has(n)) matches.push(n);
}
check("live: >= 3 VERBATIM bundle lines embedded in the payload (content, not only paths)",
  matches.length >= 3,
  `verbatimHits=${matches.length} e.g. ${JSON.stringify(matches.slice(0, 2).map((m) => m.slice(0, 90)))}`);

const hasExtractMarker = payload.includes("```") || /^\s*> /m.test(payload);
check("live: extract marker present (fenced block or blockquote)",
  hasExtractMarker, `fenced=${payload.includes("```")} blockquoted=${/^\s*> /m.test(payload)}`);

const citeHits = (payload.match(/[\w./\\-]+\.md:\d+/g) ?? []).length;
check("live: at least one file:line cite alongside the quotes (content AND pointer)",
  citeHits >= 1, `cites=${citeHits}`);

// Informational: how pointer-heavy vs content-heavy the payload is.
const nonEmpty = payload.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
console.log(`PAYLOAD lines=${nonEmpty} bytes=${bytes} verbatim=${matches.length} cites=${citeHits} wall=${wall} ms tokensIn=${run.tokensIn} tokensOut=${run.tokensOut}`);

for (const r of results) console.log(r);
if (failed) {
  console.log(`\n${failed} CHECK(S) FAILED`);
  process.exit(1);
}
console.log(`\nALL PASS (okf-inline LIVE injection proof, ${results.length} checks, ${wall} ms)`);
process.exit(0);