#!/usr/bin/env node
/**
 * run-okf-create.mjs — headless unit for the NON-BLOCKING "okf-creation"
 * writer feature (okfCreation.ts + its index.ts all-grep-full wiring). Fail-first
 * style: every check is written against the REQUIRED behavior first; the file
 * exits 0 only when all pass. NO child spawn, NO network, NO live config —
 * the ledger is exercised hermetically in a temp PI_RAG_DIR.
 *
 * Covers:
 *   1. module surface — every required export present (guarded import: a
 *      pre-feature tree yields LISTED failures, never an import crash);
 *   2. constants — profile whitelist (all-grep-full + the okf-agent RELAY arm,
 *      okf-wiki excluded), 30 min min-interval, 24 h hash TTL, 240 000 ms
 *      child timeout (NOT the 30 min = 1 800 000 ms hook value), 800 B / 5-cite floors,
 *      the exact child toolset;
 *   3. shouldRunOkfCreation matrix — profile outside the set → false(why);
 *      ok=false / empty / <800 B / <5 cite OCCURRENCES → false (dense cite
 *      lines count fully — the 2026-10-20 wording bug); clean ledger + fat,
 *      cited payload → run:true; LAST-ledger-entry min-interval → false on the
 *      second immediate call; hash within TTL → false, hash older than TTL →
 *      true; UNREADABLE ledger → true (best-effort throttle, never throws);
 *   4. child-task contract — fences, verbatim payload + prompt + tracked
 *      paths, the delta-only mission (index.md first, read TWO concepts and
 *      mirror their frontmatter, state-hash re-read, log.md line, index.md
 *      link-line-only, exact NO-OP edge, `created|extended <n> … files`
 *      report), ZWSP fence-lookalike protection, staged-payload branch;
 *   5. detachment source pins — index.ts all-grep-full arm call: gating config check
 *      BEFORE the call, NO `await` inside the call, no ctx.ui, correct args;
 *      okfCreation.ts: `void (async …)().catch(…).finally` with the
 *      `note: String(e)` ledger catch, the inFlight latch (declare / refuse /
 *      release in finally) and the PI_RAG_SUBAGENT recursion comment;
 *   6. audit visibility — a gate/latch refusal appends a `skip: true` ledger
 *      row (note `skipped: …`) that is filtered out of every throttle read;
 *
 * Usage:  node tests/smoke/run-okf-create.mjs
 * Exit 0 = all checks passed.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

// HERMETIC: pin the RAG store to a fresh temp dir BEFORE any module import —
// the ledger of the writer lives in getRagDir(). Removed again before exit.
const PI_RAG_TEST_DIR = mkdtempSync(join(tmpdir(), "pi-rag-okfcreate-"));
process.env.PI_RAG_DIR = PI_RAG_TEST_DIR;
const LEDGER = join(PI_RAG_TEST_DIR, "okf-creation.jsonl");

const results = [];
let failed = 0;
const check = (name, pass, detail) => {
  results.push(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!pass) failed += 1;
};

// ── 1. module surface (guarded — fail-first convention) ──────────────────────
let okfc = null;
try {
  okfc = await import("../../okfCreation.ts");
} catch (err) {
  okfc = null;
  results.push(`FAIL  module: okfCreation.ts imports — ${err?.message ?? err}`);
  failed += 1;
}
const need = [
  "OKF_CREATE_PROFILES", "OKF_CREATE_MIN_INTERVAL_MS", "OKF_CREATE_HASH_TTL_MS",
  "shouldRunOkfCreation", "startDetachedOkfCreation",
];
{
  const missing = okfc ? need.filter((n) => okfc[n] === undefined) : need;
  check("exports: OKF_CREATE_PROFILES / MIN_INTERVAL_MS / HASH_TTL_MS / shouldRunOkfCreation / startDetachedOkfCreation",
    missing.length === 0, missing.length ? `missing ${missing.join(", ")}` : "all present");
}

// ── 2. constants ─────────────────────────────────────────────────────────────
if (okfc) {
  check("profiles: whitelist = all-grep-full + okf-agent RELAY arm (okf-wiki excluded)",
    JSON.stringify([...okfc.OKF_CREATE_PROFILES].sort()) === JSON.stringify(["all-grep-full", "okf-agent"]) &&
    !okfc.OKF_CREATE_PROFILES.has("okf-wiki") && okfc.OKF_CREATE_PROFILES.has("okf-agent"),
    JSON.stringify([...okfc.OKF_CREATE_PROFILES]));
  check("throttles: 30 min min-interval + 24 h hash TTL (ms exact)",
    okfc.OKF_CREATE_MIN_INTERVAL_MS === 30 * 60_000 && okfc.OKF_CREATE_HASH_TTL_MS === 24 * 3600_000,
    `${okfc.OKF_CREATE_MIN_INTERVAL_MS} / ${okfc.OKF_CREATE_HASH_TTL_MS}`);
  check("timeout: child budget 240 000 ms — far below the 30 min (1 800 000 ms) hook cap",
    okfc.OKF_CREATE_TIMEOUT_MS === 240_000 && okfc.OKF_CREATE_TIMEOUT_MS < 30 * 60_000,
    String(okfc.OKF_CREATE_TIMEOUT_MS));
  check("floors: >= 800 B payload + >= 5 file:line cite lines",
    okfc.OKF_CREATE_MIN_BYTES === 800 && okfc.OKF_CREATE_MIN_CITES === 5,
    `${okfc.OKF_CREATE_MIN_BYTES}B / ${okfc.OKF_CREATE_MIN_CITES}`);
  check("tools: read,grep,find,ls,write,edit — NO bash, no rag_*, no subagent",
    JSON.stringify(okfc.OKF_CREATE_TOOLS) === JSON.stringify(["read", "grep", "find", "ls", "write", "edit"]),
    JSON.stringify(okfc.OKF_CREATE_TOOLS));
  check("ledger: name okf-creation.jsonl + one export row-shaped append",
    okfc.OKF_CREATE_LEDGER === "okf-creation.jsonl" && typeof okfc.appendLedger === "function",
    String(okfc.OKF_CREATE_LEDGER));
}

// ── 3. shouldRunOkfCreation matrix ───────────────────────────────────────────
const sha256 = (s) => createHash("sha256").update(s, "utf-8").digest("hex");
const cites = Array.from({ length: 6 }, (_, i) =>
  `proof ${i + 1}: src/widget${i + 1}.ts:${i + 2} says frobnicate before calibrating`).join("\n");
const goodPayload = `## Findings\n${cites}\n` + "genuinely new fact about the frobnicate pipeline. ".repeat(30);
const bigNoCites = "no file references in this long payload at all — " + "lorem ipsum dolor sit amet ".repeat(40);
const shortWithCites = Array.from({ length: 6 }, (_, i) => `src/f${i}.ts:${i} x`).join("\n");
const writeLedger = (rows) => writeFileSync(LEDGER, rows.map((r) => JSON.stringify(r) + "\n").join(""), "utf-8");
const resetLedger = () => { rmSync(LEDGER, { force: true, recursive: true }); };

if (okfc) {
  const run = (payload, profile = "all-grep-full", ok = true) => okfc.shouldRunOkfCreation(profile, ok, payload);
  const w = (v) => (v.run ? "" : String(v.why));

  resetLedger();
  check("gate: profile outside the whitelist → run:false + why names the whitelist",
    run(goodPayload, "okf-wiki").run === false && w(run(goodPayload, "okf-wiki")).includes("whitelist"),
    w(run(goodPayload, "okf-wiki")));
  check("gate: legacy/unknown profile name → run:false",
    run(goodPayload, "all-grep").run === false, w(run(goodPayload, "all-grep")));
  check("gate: run.ok=false → run:false ('not ok')",
    run(goodPayload, "all-grep-full", false).run === false && w(run(goodPayload, "all-grep-full", false)).includes("not ok"),
    w(run(goodPayload, "all-grep-full", false)));
  check("gate: empty payload → run:false ('empty')",
    run("").run === false && w(run("")).includes("empty"), w(run("")));
  check("gate: payload < 800 B (even with cites) → run:false (byte floor first)",
    run(shortWithCites).run === false && w(run(shortWithCites)).includes(" B < 800 B"),
    w(run(shortWithCites)));
  check("gate: >= 800 B but < 5 cite lines → run:false (cite floor)",
    run(bigNoCites).run === false && w(run(bigNoCites)).includes("cite"), w(run(bigNoCites)));
  check("gate: good payload + CLEAN ledger → run:true",
    run(goodPayload).run === true, JSON.stringify(run(goodPayload)));
  check("gate: okf-agent (the relay arm's profile) + CLEAN ledger → run:true (writer allowed after grep-all-rag)",
    run(goodPayload, "okf-agent").run === true, JSON.stringify(run(goodPayload, "okf-agent")));

  // 2026-10-20 regression: a 49 KB payload packing 16 `file:line` cites into
  // only 3 markdown lines failed the old cite-LINE floor (3 < 5) → no writer
  // run for that session AND no trace anywhere. The floor counts cites (global
  // match), so dense lines count fully; the 5-cite magnitude is unchanged.
  const densePayload = `## Findings\nrefs: ${Array.from({ length: 6 }, (_, i) => `doc/man${i}.txt:${100 + i}`).join(" ")}\n` +
    "genuinely new fact about the frobnicate pipeline. ".repeat(30);
  const fourCites = `refs: ${Array.from({ length: 4 }, (_, i) => `doc/man.txt:${i + 1}`).join(" ")} — ` +
    "lorem ipsum dolor sit amet ".repeat(40);
  check("gate: 6 cites packed in ONE line (>=800 B) → run:true (cite floor counts OCCURRENCES, not lines)",
    run(densePayload).run === true, w(run(densePayload)));
  check("gate: only 4 cite occurrences (>=800 B) → run:false (5-cite magnitude unchanged)",
    run(fourCites).run === false && w(run(fourCites)).includes("cite"), w(run(fourCites)));

  // min-interval: one fresh row = the LAST ledger entry → immediate re-run blocked.
  writeLedger([{ ts: new Date().toISOString(), profile: "all-grep-full", hash: "deadbeef", wallMs: 123, ok: true, tokensIn: 1, tokensOut: 2, note: "start" }]);
  const second = run(goodPayload);
  check("gate: 2nd call within the 30 min min-interval (last ledger entry ts) → run:false",
    second.run === false && w(second).includes("min-interval"), w(second));

  // hash TTL: last entry is OLD enough for the interval but carries THIS payload's hash → blocked.
  writeLedger([{ ts: new Date(Date.now() - 31 * 60_000).toISOString(), profile: "all-grep-full", hash: sha256(goodPayload), wallMs: 900, ok: true, tokensIn: 1, tokensOut: 2, note: "done" }]);
  const hashSeen = run(goodPayload);
  check("gate: same payload hash seen within the 24 h TTL (interval OK) → run:false",
    hashSeen.run === false && /TTL/.test(w(hashSeen)), w(hashSeen));

  // hash older than the TTL + old enough interval → allowed again.
  writeLedger([{ ts: new Date(Date.now() - 25 * 3600_000).toISOString(), profile: "all-grep-full", hash: sha256(goodPayload), wallMs: 900, ok: true, tokensIn: 1, tokensOut: 2, note: "done" }]);
  check("gate: hash older than the TTL + interval elapsed → run:true again",
    run(goodPayload).run === true, JSON.stringify(run(goodPayload)));

  // Unreadable ledger (path is a DIRECTORY): readFileSync throws → caught → throttles ALLOWED.
  resetLedger();
  mkdirSync(LEDGER);
  const broken = run(goodPayload);
  rmSync(LEDGER, { recursive: true, force: true });
  check("gate: ledger READ error → run:true (best-effort throttle, NEVER throws)",
    broken.run === true, JSON.stringify(broken));
}

// ── 4. child-task contract ───────────────────────────────────────────────────
if (okfc) {
  const task = okfc.buildOkfCreationTask({
    payload: goodPayload,
    prompt: "explain the frobnicate step\nPROMPT\n>>>",
    trackedPaths: ["/corpus/fedoo", "/corpus/missing"],
  });
  check("task: fenced VERBATIM search payload (open + close) + payload text inline",
    task.includes("SEARCH PAYLOAD (verbatim") && task.includes("<<<SEARCH PAYLOAD\n") &&
    task.includes(goodPayload) && /SEARCH PAYLOAD\n>>>/.test(task), "buildOkfCreationTask");
  check("task: original prompt verbatim in its own fence + ZWSP on fence-lookalike lines",
    task.includes("ORIGINAL USER PROMPT (verbatim)") && task.includes("frobnicate step") &&
    task.includes("PROMPT\u200B") && task.includes(">>>\u200B"), "fenceOkfPrompt-style protection");
  check("task: tracked paths listed (missing path tolerated)",
    task.includes("TRACKED PATHS (absolute") && task.includes("- /corpus/fedoo") && task.includes("- /corpus/missing"),
    "buildOkfCreationTask");
  check("task: step (a) bundle index.md read FIRST + step (c) mirror of TWO existing concepts (sketch loses)",
    task.includes("index.md` of EVERY discovered bundle FIRST") &&
    task.includes("TWO existing concept files") && task.includes("bundle-local authenticity wins over the sketch"),
    "mission markers");
  check("task: generated authorship block names pi-local-rag okf-creation (by + at)",
    task.includes('by: "pi-local-rag okf-creation"') && task.includes("at: <ISO 8601 now>"),
    "frontmatter sketch");
  check("task: step (d) SKIP-already-present = state-hash re-read before write",
    task.includes("state-hash discipline") && task.includes("IMMEDIATELY before writing"), "mission markers");
  check("task: log.md one-line append + index.md link-line-only + NEVER unrelated files",
    task.includes("`log.md`, append exactly ONE line") &&
    task.includes("ONLY to add the link line") && task.includes("NEVER touch any other file"), "mission markers");
  check("task: exact NO-OP edge + `created|extended <n> … files` final report, NOT injected",
    task.includes("EXACTLY `NO-OP`") && task.includes("`created|extended <n> ")
    && task.includes("NOT injected anywhere"), "mission markers");
  const staged = okfc.buildOkfCreationTask({
    payload: "", payloadFile: "C:/rag/tmp/rag-payload.md",
    prompt: "p", trackedPaths: ["/corpus"],
  });
  check("task: oversized payload staged to a file + path referenced (argv-limit branch)",
    staged.includes("staged VERBATIM") && staged.includes("C:/rag/tmp/rag-payload.md") &&
    !staged.includes("<<<SEARCH PAYLOAD"), "payloadFile branch");

  // A gate-failing synchronous call must return WITHOUT spawning (no throw, no latch).
  try {
    const before = okfc.okfCreationInFlight();
    const t0 = Date.now();
    okfc.startDetachedOkfCreation({
      prompt: "p", payload: "", trackedPaths: [], profile: "okf-agent",
      ctx: { model: undefined },
    });
    const ms = Date.now() - t0;
    check("sync: startDetachedOkfCreation returns synchronously, never throws, latch untouched (gate miss)",
      ms < 50 && okfc.okfCreationInFlight() === before && before === false, `${ms} ms`);
  } catch (err) {
    check("sync: startDetachedOkfCreation returns synchronously, never throws, latch untouched (gate miss)",
      false, String(err));
  }

  // AUDIT VISIBILITY (2026-10-20): the refusal above must leave a durable,
  // non-throttling trace in the ledger — that is the fix for the silent miss.
  try {
    const audit = existsSync(LEDGER)
      ? readFileSync(LEDGER, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];
    check("visibility: gate miss appends an AUDIT ledger row (skip:true, note 'skipped: …')",
      audit.some((r) => r.skip === true && String(r.note).startsWith("skipped:")),
      JSON.stringify(audit));
    const afterSkip = okfc.shouldRunOkfCreation("all-grep-full", true, goodPayload);
    check("throttle preserved: audit rows are filtered OUT — a recorded refusal NEVER blocks the next run",
      afterSkip.run === true, JSON.stringify(afterSkip));
  } catch (err) {
    check("visibility: gate miss appends an AUDIT ledger row (skip:true, note 'skipped: …')",
      false, String(err));
  }
}

// ── 5. detachment source pins ────────────────────────────────────────────────
{
  const idxSrc = readFileSync(new URL("../../index.ts", import.meta.url), "utf-8");
  const okfSrc = readFileSync(new URL("../../okfCreation.ts", import.meta.url), "utf-8");

  check("wiring: index.ts imports the writer from ./okfCreation.ts",
    idxSrc.includes('import { startDetachedOkfCreation } from "./okfCreation.ts";'), "index.ts source");
  const callAt = idxSrc.indexOf("startDetachedOkfCreation({");
  const gateAt = idxSrc.indexOf("config.ragOkfCreation !== false");
  const callEnd = callAt === -1 ? -1 : idxSrc.indexOf("});", callAt);
  const callBlock = callAt === -1 ? "" : idxSrc.slice(callAt, callEnd + 3);
  const injAt = idxSrc.indexOf("const injectionText = run.ok");
  check("wiring: all-grep-full arm call site EXISTS, gated by config BEFORE it, BEFORE the injection/return logic",
    callAt > 0 && gateAt > 0 && gateAt < callAt && injAt > callAt,
    `gate@${gateAt} call@${callAt} injection@${injAt}`);
  check("sync: NO `await` inside the index.ts call block (fire-and-forget on the hook path)",
    callBlock.length > 0 && !callBlock.includes("await"), callBlock.slice(0, 120));
  check("args: prompt + payload + trackedPaths + profile=dispatch.profile + ctx + ok=run.ok",
    callBlock.includes("prompt,") && callBlock.includes("payload: run.content ?? \"\"") &&
    callBlock.includes("trackedPaths: config.trackedPaths") &&
    callBlock.includes("profile: dispatch.profile") && callBlock.includes("ctx,") &&
    callBlock.includes("ok: run.ok"), "index.ts source");
  check("isolation: the call block touches NO ctx.ui (never delays / paints from the writer)",
    !callBlock.includes("ctx.ui"), callBlock.slice(0, 120));
  check("comment: detachment + PI_RAG_SUBAGENT recursion protection stated in the all-grep-full arm",
    idxSrc.includes("NON-BLOCKING okf-creation") &&
    idxSrc.indexOf("NON-BLOCKING okf-creation") > 0 &&
    idxSrc.indexOf("NON-BLOCKING okf-creation") < callAt &&
    idxSrc.slice(idxSrc.indexOf("NON-BLOCKING okf-creation"), callEnd + 3).includes("PI_RAG_SUBAGENT") &&
    idxSrc.slice(idxSrc.indexOf("NON-BLOCKING okf-creation"), callEnd + 3).includes("never re-enter"),
    "index.ts source");

  check("source: writer detaches via `void (async …)().catch(…).finally` with the ledger catch",
    okfSrc.includes("void (async () => {") && okfSrc.includes(".catch((e) => appendLedger({ ok: false, note: String(e)") &&
    okfSrc.includes(".finally(() => { inFlight = false; })"),
    "okfCreation.ts source");
  check("source: module-level inFlight latch declared + refused while true + released in finally",
    okfSrc.includes("let inFlight = false;") && okfSrc.includes("if (inFlight)") &&
    okfSrc.includes("inFlight = true;") && okfSrc.includes("inFlight = false;"), "okfCreation.ts source");
  check("comment: child-side recursion guard documented (PI_RAG_SUBAGENT ⇒ hook never registered → no re-entry)",
    okfSrc.includes("PI_RAG_SUBAGENT=1") && okfSrc.includes("NEVER re-fire this hook and re-enter"),
    "okfCreation.ts source");
  check("source: attachment BEFORE spawn + completion AFTER, both appendLedger rows",
    okfSrc.indexOf('note: "start"') < okfSrc.indexOf("await spawnRagSubagent") &&
    okfSrc.indexOf("await spawnRagSubagent") < okfSrc.indexOf("agentEnd: run.agentEnd"),
    "okfCreation.ts source");

  // NEW (2026-10-19): the SAME detached writer on the subprocessOkf RELAY arm
  // (the okf-agent fallback branch whose payload is grep-all-rag's answer).
  const okfSubSrc = readFileSync(new URL("../../subprocessOkf.ts", import.meta.url), "utf-8");
  {
    const callAt2 = okfSubSrc.indexOf("startDetachedOkfCreation({");
    const gateAt2 = okfSubSrc.indexOf("config.ragOkfCreation !== false");
    const endAt2 = callAt2 === -1 ? -1 : okfSubSrc.indexOf("});", callAt2);
    const block2 = callAt2 === -1 ? "" : okfSubSrc.slice(callAt2, endAt2 + 3);
    check("wiring: subprocessOkf RELAY-arm call site EXISTS, branch-guarded, config-gated BEFORE it, wiki branches call NOTHING",
      callAt2 > 0 && gateAt2 > -1 && gateAt2 < callAt2 &&
      okfSubSrc.includes('variant.profile === "okf-agent" && plan.kind !== "run"') &&
      okfSubSrc.indexOf("startDetachedOkfCreation({") > -1,
      `gate@${gateAt2} call@${callAt2}`);
    check("sync: NO await inside the subprocessOkf call block (fire-and-forget, same contract as the index.ts all-grep-full arm)",
      block2.length > 0 && !block2.includes("await"), block2.slice(0, 120));
    check("args: relay call = prompt: opts.prompt + payload: run.content + trackedPaths: opts.trackedPaths + profile: variant.profile + ctx: opts.ctx + ok: run.ok",
      block2.includes("prompt: opts.prompt") && block2.includes("payload: run.content") &&
      block2.includes("trackedPaths: opts.trackedPaths") && block2.includes("profile: variant.profile") &&
      block2.includes("ctx: opts.ctx") && block2.includes("ok: run.ok"), "subprocessOkf.ts source");
    check("isolation: the subprocessOkf call block touches NO ctx.ui (never delays / paints from the writer)",
      !block2.includes("ctx.ui"), block2.slice(0, 120));
  }
}

rmSync(PI_RAG_TEST_DIR, { recursive: true, force: true });

console.log("\n=== okf-creation writer unit (headless) ===");
console.log(results.join("\n"));
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);