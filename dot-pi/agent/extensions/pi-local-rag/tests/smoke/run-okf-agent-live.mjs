#!/usr/bin/env node
/**
 * run-okf-agent-live.mjs — LIVE spawn proof for the `okf-agent` RAG profile
 * (the ROUTER variant, appended 2026-10-17). Companion of
 * run-okf-inline-live.mjs: instead of prompting a child directly, it drives the
 * PRODUCTION entry point runSubprocessOkfOnly({variant: "okf-agent"}) with REAL
 * LLM children and proves the NESTED subagent chain end to end.
 *
 * Scenarios (up to 3 sequential LLM children + 1 nested grep child):
 *
 *   A (critical) — FALLBACK → NESTED RELAY: mkdtemp fixture tree with NO okf/
 *      bundle and one md file carrying a fixture-only value (0.42 mm
 *      grommet press-fit clearance). plan != "run" → the router child spawns
 *      with buildOkfAgentFallbackSystemPrompt and must quick-probe, call the
 *      extension `subagent` tool ONCE with {agent:"grep-all-rag"} and relay the
 *      answer. Proofs asserted:
 *        - run.ok === true; run.content non-null and NOT the UNRELATED void;
 *        - content carries `0.42` (or a file:line cite of the fixture file);
 *        - ~/.pi/agent/extensions/subagent/usage-log.jsonl LAST entry =
 *          {agent:"grep-all-rag", exitCode:0, ts inside this attempt's window}
 *          → the nested spawn REALLY happened.
 *      ONE targeted retry is allowed on a failed attempt (protocol), then the
 *      final attempt's facts are asserted; a 2nd failure = FAIL + evidence.
 *
 *   B — UNRELATED EXIT of the same fallback branch: prompt provably absent
 *      from the fixture → the run must end at the VOID edge. Asserted exactly
 *      like run-okf-inline-live.mjs asserts that outcome (isOkfUnrelated on
 *      the raw child final message) plus the runner contract
 *      (ok=false, content=null, the "payload edge" note, frame outcome "void").
 *
 *   C — OKF MATCHED BRANCH → the WIKI pipe (since the 2026-10-18 router
 *      change the MATCHED branch renders buildOkfWikiSystemPrompt — "okf-wiki
 *      as FIRST option"; the old inline import is GONE): tracked paths read READ-ONLY from
 *      ~/.pi/rag/config.json (UTF-8 BOM stripped before JSON.parse); the
 *      question comes from the STABLE suite source run-okf-inline-live.mjs
 *      uses (tests/ab2/questions.json, id fedoo_stresseq_nlgeom — the previous
 *      auto-built index-bullet question made the child answer a META-response).
 *      Gates BEFORE any spawn (SKIP + evidence, exit 0, as the inline test does
 *      for plan != "run"): plan.kind === "run" AND dominant = the suite
 *      corpus's own okf bundle AND that bundle's index.md demonstrably carries
 *      a distinctive question term. Then runSubprocessOkfOnly(okf-agent) with
 *      the LIVE production cap `ragSubagentHookTimeoutMs` (30 min = 1 800 000 ms
 *      — NOT the 300 000 test budget): payload line 1 = `OKF bundles: …`, ≥ 1 file:line
 *      cite, non-UNRELATED; ONE targeted retry max (attemptLoop protocol).
 *      MODEL ALIGNMENT (test-only fix): the headless ctx stub below has NO
 *      model registry, so resolveGrepModel would fall through to
 *      GREP_MODEL = "alan/qwen-3.8-27b" — a path NEVER taken in production (the
 *      hook passes a REAL ctx whose session model is the settings default
 *      defaultProvider/defaultModel). To mirror production semantics the test
 *      resolves that settings default itself (provider/id) and passes it as
 *      `model:` — the FIRST precedence in resolveGrepModel (opts.model >
 *      ragModel > ctx.model > GREP_MODEL) — and prints `model=<value>` on C's
 *      gate line so the report PROVES the alignment. On any read/parse
 *      problem the model stays undefined → previous behavior (GREP_MODEL).
 *
 * Harness conventions copied from run-okf-inline-live.mjs: PI_CLI_PATH pin,
 * headless ctx stub (setWidget never invokes the factory), printed
 * `PASS/FAIL  <name> — <detail>` lines, live config + usage log READ-ONLY,
 * exit 0 ONLY when every executed assert passes. NO tests/ab2/* benchmark is
 * executed, NO production source is touched.
 *
 * Usage:  node tests/smoke/run-okf-agent-live.mjs [--only-c]   (from the extension root)
 *         --only-c → skip the proven scenarios A/B, run ONLY scenario C.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Pin the global pi the main session runs (runner convention) — needed to
// resolve getAgentDir() for agents/*.md and to spawn the SAME cli the main
// session uses.
const cli = join(homedir(), "AppData", "Roaming", "npm", "node_modules",
  "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
if (!process.env.PI_CLI_PATH && existsSync(cli)) process.env.PI_CLI_PATH = cli;

const {
  OKF_VARIANTS, planOkfRun, isOkfUnrelated, runSubprocessOkfOnly,
  buildOkfWikiSystemPrompt, buildOkfFreshnessHeader, okfQueryTerms,
} = await import("../../subprocessOkf.ts");
const { shortlistWikiConcepts } = await import("../../wikiShortlist.ts");

// Same getAgentDir() resolution the subagent extension uses for its log.
let agentDir = join(homedir(), ".pi", "agent");
try {
  const pi = await import("@earendil-works/pi-coding-agent");
  if (typeof pi.getAgentDir === "function") agentDir = pi.getAgentDir();
} catch { /* fall back to the default ~/.pi/agent */ }
const USAGE_LOG = join(agentDir, "extensions", "subagent", "usage-log.jsonl");
const RAG_CONFIG = join(homedir(), ".pi", "rag", "config.json");

// Scenarios A/B only (both already proven live). Scenario C mirrors the
// PRODUCTION cap instead: live config ragSubagentHookTimeoutMs = 1 800 000 ms
// (30 min, index.ts:314 passes it straight into runSubprocessOkfOnly's timeoutMs).
const TIMEOUT_MS = 300_000;
// Adapter flag: `--only-c` skips the ALREADY-PROVEN scenarios A/B and executes
// only scenario C (the newly fixed matched branch) — used for dedicated C runs.
const ONLY_C = process.argv.includes("--only-c");
const TEST_WINDOW_START = new Date().toISOString();
console.log(`TEST WINDOW start=${TEST_WINDOW_START}  usageLog=${USAGE_LOG}`);

// ── result lines ─────────────────────────────────────────────────────────────
let totalFailed = 0;
function scenario(letter, desc) {
  let fails = 0;
  const check = (name, pass, detail) => {
    const line = `${pass ? "PASS" : "FAIL"}  ${letter}: ${name}${detail ? ` — ${detail}` : ""}`;
    console.log(line);
    if (!pass) fails += 1;
  };
  const finish = (skipReason) => {
    const real = skipReason
      ? `SKIP  ${letter} — ${skipReason}`
      : `${fails ? "FAIL" : "PASS"}  ${letter} — ${desc}${fails ? ` (${fails} check(s) failed)` : ""}`;
    console.log(real);
    if (!skipReason && fails) totalFailed += 1;
  };
  return { check, finish };
}

// ── headless ctx stub (real-harness UI semantics, factory never invoked) ─────
const makeCtx = () => ({
  ui: {
    setWidget: () => { /* headless: no factory render */ },
    setStatus: () => {},
    notify: () => {},
    onTerminalInput: () => () => {},
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  },
  model: undefined, // NO registry on the stub → WITHOUT opts.model, resolveGrepModel
  // would land on GREP_MODEL — NOT a production path (see resolveSettingsDefaultModel).
});

/**
 * MODEL-ALIGNMENT (TEST FILE ONLY): the settings default model,
 * `defaultProvider`/`defaultModel` from ~/.pi/agent/settings.json, formatted
 * `provider/id` — the value production's REAL ctx carries as its session
 * model, so resolveGrepModel picks it at the ctx.model step. The stub has no
 * registry (makeCtx.model = undefined), so without this the test would spawn
 * the GREP_MODEL fallback (alan/qwen-3.8-27b), a path production never takes.
 * ANY read/parse/shape problem → undefined → current behavior (GREP_MODEL).
 */
const SETTINGS_PATH = join(homedir(), ".pi", "agent", "settings.json");
const resolveSettingsDefaultModel = () => {
  try {
    const raw = readFileSync(SETTINGS_PATH, "utf-8");
    const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw; // BOM, as C does for rag config
    const s = JSON.parse(text);
    const provider = typeof s?.defaultProvider === "string" ? s.defaultProvider.trim() : "";
    const id = typeof s?.defaultModel === "string" ? s.defaultModel.trim() : "";
    return provider && id ? `${provider}/${id}` : undefined;
  } catch {
    return undefined; // read/parse problem → keep current behavior (GREP_MODEL)
  }
};

// ── the production spawn, ONE attempt ────────────────────────────────────────
async function runAttempt(label, optsFactory) {
  const startedIso = new Date().toISOString();
  const t0 = Date.now();
  let frame = null;
  let err = null;
  let run = null;
  const opts = optsFactory();
  console.log(`SPAWNING ${label} — variant=okf-agent tools=${OKF_VARIANTS["okf-agent"].tools.join(",")} timeoutMs=${opts.timeoutMs} started=${startedIso}`);
  const beat = setInterval(
    () => console.log(`  … ${label} still running (${Math.round((Date.now() - t0) / 1000)} s)`),
    15_000,
  );
  beat.unref?.();
  try {
    run = await runSubprocessOkfOnly({
      ...opts,
      appendFrame: (f) => { frame = f; },
    });
  } catch (e) {
    err = e;
  } finally {
    clearInterval(beat);
  }
  return { run, frame, err, startedIso, wall: Date.now() - t0 };
}

const readUsageLast = () => {
  try {
    const lines = readFileSync(USAGE_LOG, "utf-8").split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return { err: "empty usage log" };
    return { entry: JSON.parse(lines[lines.length - 1]) };
  } catch (e) {
    return { err: String(e) };
  }
};

/** Retry protocol: one targeted retry per scenario, then the FINAL attempt's
 *  facts are the ones asserted (no papering over — evidence always printed). */
async function attemptLoop(letter, label, optsFactory, assess) {
  let facts = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = await runAttempt(label, optsFactory);
    facts = assess(res);
    console.log(`${letter} attempt ${attempt} wall=${res.wall} ms ${facts.summary}`);
    if (!facts.problems.length || attempt === 2) break;
    console.log(`NOTE ${letter} attempt ${attempt} FAILED — ONE targeted retry (attempt 2/2): ${facts.problems.join(" | ")}`);
  }
  return facts;
}

const ex = (text, n) => text.split(/\r?\n/).slice(0, n).join("\n");

// ── fixture: tracker tree WITHOUT any okf/ bundle, one unique value ─────────
const fixtureDir = mkdtempSync(join(tmpdir(), "okf-agent-live-"));
const fixtureFile = join(fixtureDir, "grommet-pressfit-notes.md");
writeFileSync(fixtureFile, [
  "# Grommet press-fit — shop-floor notes",
  "",
  "Fixture file for the okf-agent LIVE proof. This tree contains NO okf/ bundle.",
  "The antifriction grommet press-fit clearance is 0.42 mm.",
  "Second batch: die temperature 118 C, dwell 6 s, tool steel insert B.",
  "",
].join("\n"), "utf-8");

let mainErr = null;
try {
  // --only-c: A and B are the previously PROVEN fallback-branch checks
  // (both PASSed live 2026-10-17) — skipped wholesale, C always runs.
  if (!ONLY_C) {
    // ═══ SCENARIO A — FALLBACK → NESTED grep-all-rag relay ═══════════════════
    const A = scenario("A", "fallback router → nested grep-all-rag relay (real LLM chain, usage-log proof)");
    const PROMPT_A = "What is the antifriction grommet press-fit clearance? Give the exact numeric value and where it is documented.";
    const planA = planOkfRun([fixtureDir], PROMPT_A);
    A.check("precondition: fixture tree has NO okf bundle → plan != run (fallback branch)",
      planA.kind !== "run", `plan=${planA.kind}${planA.note ? ` (${planA.note})` : ""}`);
    A.check("precondition: okf-agent tool allowlist carries `subagent` (nesting capability)",
      OKF_VARIANTS["okf-agent"].tools.includes("subagent"),
      OKF_VARIANTS["okf-agent"].tools.join(","));

    const assessA = (res) => {
      const run = res.run;
      const content = run?.content ?? null;
      const usage = readUsageLast();
      const tsMs = usage.entry ? Date.parse(usage.entry.ts) : NaN;
      const okRun = !!run && run.ok === true && !res.err;
      const hasContent = content !== null && content.length > 0;
      const nonVoid = hasContent && !isOkfUnrelated(content);
      const valueOk = nonVoid && (content.includes("0.42") || /grommet-pressfit-notes\.md:\d+/.test(content));
      const tsInWindow = Number.isFinite(tsMs)
        && tsMs >= Date.parse(res.startedIso) - 2000
        && tsMs <= Date.now() + 5000;
      const usageOk = usage.entry?.agent === "grep-all-rag" && usage.entry?.exitCode === 0 && tsInWindow;
      const problems = [];
      if (res.err) problems.push(`run threw: ${res.err}`);
      if (res.err || run) {
        if (!okRun) problems.push(`run.ok=${run?.ok ?? "-"} note=${JSON.stringify(run?.note ?? null)} frame=${res.frame?.outcome ?? "-"} frameNote=${JSON.stringify(res.frame?.note ?? null)}`);
        else {
          if (!nonVoid) problems.push(`void/empty content=${JSON.stringify((content ?? "").slice(0, 60))}`);
          else if (!valueOk) problems.push("content lacks the fixture value 0.42 and the fixture file cite");
        }
        if (!usage.entry) problems.push(`usage log unreadable: ${usage.err}`);
        else if (!usageOk) problems.push(`usage LAST entry wrong: ${JSON.stringify(usage.entry)}`);
      }
      return {
        res, run, content, usage, okRun, nonVoid, valueOk, usageOk, tsInWindow, problems,
        summary: `ok=${run?.ok ?? "-"} content=${content === null ? "null" : `${content.length}ch`} usage=${usage.entry ? `${usage.entry.agent}/${usage.entry.exitCode}` : usage.err}`,
      };
    };
    const factsA = await attemptLoop("A", "okf-agent FALLBACK", () => ({
      prompt: PROMPT_A,
      ctx: makeCtx(),
      trackedPaths: [fixtureDir],
      timeoutMs: TIMEOUT_MS,
      thinkingLevel: "off", // mirror of run-okf-inline-live.mjs (cheapest — the CONTRACT is under test)
      variant: "okf-agent",
    }), assessA);

    const payloadA = factsA.content ?? factsA.res.frame?.payload ?? "";
    console.log(`A PAYLOAD (first 15 lines of ${payloadA.length} chars, wall=${factsA.res.wall} ms tokensIn=${factsA.run?.tokensIn ?? "-"} tokensOut=${factsA.run?.tokensOut ?? "-"}) —`);
    console.log(ex(payloadA || "(none)", 15));
    if (!factsA.nonVoid || !factsA.valueOk) {
      console.log(`A EXCERPT (first 40 lines — failure evidence) — outcome=${factsA.res.frame?.outcome ?? "-"} note=${JSON.stringify(factsA.res.frame?.note ?? factsA.run?.note ?? null)}`);
      console.log(ex(payloadA || "(no payload)", 40));
    }
    console.log(`A USAGE-LAST ${JSON.stringify(factsA.usage.entry ?? { error: factsA.usage.err })}`);

    A.check("child finished ok (agent_end, no error/timeout)",
      factsA.okRun,
      `wall=${factsA.res.wall} ms ok=${factsA.run?.ok} note=${JSON.stringify(factsA.run?.note ?? null)} frame=${factsA.res.frame?.outcome ?? "-"}` +
      (factsA.res.err ? ` err=${factsA.res.err}` : ""));
    A.check("payload is non-null and NOT the UNRELATED void edge",
      factsA.nonVoid,
      JSON.stringify((factsA.content ?? "").slice(0, 80)) + (factsA.content === null ? ` frame=${factsA.res.frame?.outcome} frameNote=${JSON.stringify(factsA.res.frame?.note ?? null)}` : ""));
    A.check("payload carries the fixture-only value 0.42 (or a file:line cite of the fixture file)",
      factsA.valueOk,
      factsA.content === null ? "content=null (relay never produced a payload)"
        : `has042=${factsA.content.includes("0.42")} hasCite=${/grommet-pressfit-notes\.md:\d+/.test(factsA.content)}`);
    A.check("usage-log LAST entry = nested grep-all-rag spawn (agent, exitCode 0, ts in attempt window)",
      factsA.usageOk,
      factsA.usage.entry
        ? `${JSON.stringify(factsA.usage.entry)} (window ${factsA.res.startedIso} → now)`
        : `unreadable: ${factsA.usage.err}`);
    A.finish();

    // ═══ SCENARIO B — UNRELATED exit (void edge) ═════════════════════════════
    const B = scenario("B", "UNRELATED exit of the fallback branch (runner void edge)");
    const PROMPT_B = "Derive the Bethe–Salpeter equation from first principles and explain every term in detail.";
    const planB = planOkfRun([fixtureDir], PROMPT_B);
    B.check("precondition: fixture tree has NO okf bundle for the absent question → plan != run",
      planB.kind !== "run", `plan=${planB.kind}${planB.note ? ` (${planB.note})` : ""}`);

    const assessB = (res) => {
      const run = res.run;
      const voidResult = !!run && run.ok === false && run.content === null;
      const edgeNote = run?.note === "unrelated to the corpus — nothing to inject (payload edge)";
      const predicateOk = res.frame?.outcome === "void" && isOkfUnrelated(res.frame?.payload ?? "");
      const problems = [];
      if (res.err) problems.push(`run threw: ${res.err}`);
      if (!voidResult) problems.push(`run.ok=${run?.ok ?? "-"} content=${run?.content === undefined ? "-" : JSON.stringify(String(run.content).slice(0, 60))} note=${JSON.stringify(run?.note ?? null)}`);
      if (!predicateOk) problems.push(`frame.outcome=${res.frame?.outcome ?? "-"} payload=${JSON.stringify((res.frame?.payload ?? "").slice(0, 60))}`);
      return {
        res, run, voidResult, edgeNote, predicateOk, problems,
        summary: `ok=${run?.ok ?? "-"} content=${run?.content === undefined ? "-" : JSON.stringify(run.content)} note=${JSON.stringify(run?.note ?? null)} frame=${res.frame?.outcome ?? "-"}`,
      };
    };
    const factsB = await attemptLoop("B", "okf-agent FALLBACK (absent question)", () => ({
      prompt: PROMPT_B,
      ctx: makeCtx(),
      trackedPaths: [fixtureDir],
      timeoutMs: TIMEOUT_MS,
      thinkingLevel: "off",
      variant: "okf-agent",
    }), assessB);

    console.log(`B VOID FIELDS — ok=${factsB.run?.ok} escaped=${factsB.run?.escaped} content=${JSON.stringify(factsB.run?.content)} wallMs=${factsB.run?.wallMs ?? factsB.res.wall} tokensIn=${factsB.run?.tokensIn ?? "-"} tokensOut=${factsB.run?.tokensOut ?? "-"} note=${JSON.stringify(factsB.run?.note ?? null)}`);
    console.log(`B FRAME — outcome=${factsB.res.frame?.outcome ?? "-"} note=${JSON.stringify(factsB.res.frame?.note ?? null)} payload=${JSON.stringify((factsB.res.frame?.payload ?? "").slice(0, 80))}`);

    B.check("run ends at the void edge (ok=false, content=null)",
      factsB.voidResult,
      `ok=${factsB.run?.ok} content=${JSON.stringify(factsB.run?.content)} wall=${factsB.res.wall} ms`);
    B.check("raw final message matches the UNRELATED void predicate (isOkfUnrelated, same contract as run-okf-inline-live.mjs)",
      factsB.predicateOk,
      `frame.outcome=${factsB.res.frame?.outcome ?? "-"} payload=${JSON.stringify((factsB.res.frame?.payload ?? "").slice(0, 60))}`);
    B.check("void note is the payload-edge note (nothing gets injected)",
      factsB.edgeNote,
      JSON.stringify(factsB.run?.note ?? null));
    B.finish();
  }

  // ═══ SCENARIO C — OKF MATCHED branch (WIKI-FIRST) ═════════════════════
  const C = scenario("C", "OKF matched branch → WIKI funnel payload under the OKF bundles header (router wiki-first)");
  const stripBom = (s) => (s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);
  let cfgRaw = null;
  let cfgErr = null;
  try {
    cfgRaw = stripBom(readFileSync(RAG_CONFIG, "utf-8"));
  } catch (e) {
    cfgErr = `cannot read ${RAG_CONFIG}: ${e instanceof Error ? e.message : String(e)}`;
  }
  let cfg = null;
  if (!cfgErr) {
    try {
      cfg = JSON.parse(cfgRaw);
    } catch (e) {
      cfgErr = `JSON.parse failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (cfgErr) {
    C.finish(cfgErr);
  } else {
    const tracked = Array.isArray(cfg?.trackedPaths) ? cfg.trackedPaths.map(String) : [];
    const withBundle = tracked.filter((p) => {
      try { return statSync(join(p, "okf", "index.md")).isFile(); } catch { return false; }
    });
    if (!withBundle.length) {
      C.finish(`no tracked path with okf\\index.md among ${tracked.length} entries: ${JSON.stringify(tracked)}`);
    } else {
      // Precondition 2 (STABLE question source, fixed after the previous
      // run's Scenario C failure): the SAME suite question
      // run-okf-inline-live.mjs uses — tests/ab2/questions.json, id
      // fedoo_stresseq_nlgeom (fallback: first corpus !== "unrelated") — NOT
      // an auto-built index-bullet question, which made the child answer a
      // META-response. Gates BEFORE any spawn → SKIP + evidence, exactly as
      // the inline test does for plan != "run" (no child spawned on a gate fail).
      const suitePath = new URL("../ab2/questions.json", import.meta.url);
      const pickSuiteQuestion = () => {
        if (!existsSync(suitePath)) return { skip: `stable question source absent: ${suitePath}` };
        let suite;
        try {
          suite = JSON.parse(readFileSync(suitePath, "utf-8"));
        } catch (e) {
          return { skip: `questions.json unreadable: ${e instanceof Error ? e.message : String(e)}` };
        }
        const q = (suite.questions ?? []).find((x) => x.id === "fedoo_stresseq_nlgeom")
          ?? (suite.questions ?? []).find((x) => x.corpus !== "unrelated");
        if (!q) return { skip: "no in-topic suite question in tests/ab2/questions.json" };
        const plan = planOkfRun(tracked, q.text);
        if (plan.kind !== "run") {
          return { skip: `plan=${plan.kind}${plan.note ? ` (${plan.note})` : ""} for suite question ${q.id} against live trackedPaths` };
        }
        // The briefed index map must be the question's OWN corpus bundle: an
        // ANSYS-dominant plan cannot locate the fedoo concept (the bundle-
        // demonstrability gap flagged from the previous run) → SKIP w/ evidence.
        const norm = (p) => String(p).replace(/[\\/]+$/, "").toLowerCase();
        const corpusRoot = suite.corpora?.[q.corpus];
        const expected = corpusRoot ? join(String(corpusRoot), "okf") : null;
        if (expected && norm(plan.dominant) !== norm(expected)) {
          return { skip: `dominant=${plan.dominant} != suite corpus bundle ${expected} — the briefed index map does not demonstrably answer ${q.id} (no spawn)` };
        }
        // Demonstrability: ≥ 1 distinctive (≥ 8 chars) question term must occur
        // in the dominant bundle's index.md (fedoo index.md:45 carries
        // `StressEquilibrium`) — the child can then actually ANSWER, not meta-respond.
        let idxText = "";
        try { idxText = stripBom(readFileSync(join(plan.dominant, "index.md"), "utf-8")); } catch { /* reported below */ }
        const terms = q.text.toLowerCase().match(/[a-z]{8,}/g) ?? [];
        const hits = terms.filter((t) => idxText.toLowerCase().includes(t));
        if (!idxText || !hits.length) {
          return { skip: `dominant index.md ${idxText ? "" : "unreadable/absent "}carries none of the question's distinctive terms ${JSON.stringify(terms)} — not demonstrably answerable (no spawn)` };
        }
        return { question: q, plan, hits };
      };
      const picked = pickSuiteQuestion();
      if (picked.skip) {
        C.finish(picked.skip);
      } else {
        const qst = picked.question;
        const planC = picked.plan;
        // LIVE production cap, mirroring index.ts:314 (config.ragSubagentHookTimeoutMs
        // → runSubprocessOkfOnly timeoutMs): live value 1 800 000 ms (30 min) —
        // NOT the 300 000 test budget that prematurely capped the previous run.
        const cTimeoutMs = Number.isFinite(Number(cfg?.ragSubagentHookTimeoutMs)) && Number(cfg.ragSubagentHookTimeoutMs) > 0
          ? Number(cfg.ragSubagentHookTimeoutMs)
          : 1_800_000;
        // MODEL ALIGNMENT — resolve the settings default model FIRST and pass
        // it as `model:` (top of resolveGrepModel precedence), exactly the value
        // production's ctx.model would resolve to; printed on the gate line.
        const cModel = resolveSettingsDefaultModel();
        console.log(`C question id=${qst.id} dominant=${planC.dominant}${
          planC.secondary ? ` secondary=${planC.secondary}` : ""} termHits=${JSON.stringify(picked.hits)} timeoutMs=${cTimeoutMs} model=${cModel ?? "(unset→GREP_MODEL)"}`);
        console.log(`C question text: ${qst.text}`);

        const assessC = (res) => {
          const run = res.run;
          const content = run?.content ?? null;
          const okRun = !!run && run.ok === true && !res.err;
          const headerOk = content !== null && content.split(/\r?\n/)[0].startsWith("OKF bundles:");
          const cites = content ? (content.match(/[\w./\\-]+\.md:\d+/g) ?? []).length : 0;
          const nonVoid = content !== null && !isOkfUnrelated(content);
          const problems = [];
          if (res.err) problems.push(`run threw: ${res.err}`);
          if (!okRun) problems.push(`run.ok=${run?.ok ?? "-"} note=${JSON.stringify(run?.note ?? null)} frame=${res.frame?.outcome ?? "-"}${res.err ? ` err=${res.err}` : ""}`);
          else {
            if (!headerOk) problems.push(`payload line 1 is not the freshness header: ${JSON.stringify((content ?? "").slice(0, 100))}`);
            if (cites < 1) problems.push("no file:line cite in payload");
            if (!nonVoid) problems.push("payload is the UNRELATED void");
          }
          return {
            res, run, content, okRun, headerOk, cites, nonVoid, problems,
            summary: `ok=${run?.ok ?? "-"} header=${headerOk} cites=${cites}`,
          };
        };
        const factsC = await attemptLoop("C", "okf-agent MATCHED (wiki-first pipe)", () => ({
          prompt: qst.text,
          ctx: makeCtx(),
          trackedPaths: tracked, // the FULL production list, as the hook passes it
          timeoutMs: cTimeoutMs, // LIVE production ragSubagentHookTimeoutMs (1 800 000 = 30 min), not TIMEOUT_MS
          thinkingLevel: "off",
          model: cModel, // FIRST precedence in resolveGrepModel — the settings default
          // production's real ctx.model carries (stub registry has none → GREP_MODEL otherwise)
          variant: "okf-agent",
        }), assessC);

        const headerLine = (factsC.content ?? "").split(/\r?\n/)[0] || "(no payload)";
        console.log(`C HEADER (payload line 1): ${headerLine}`);
        if (!factsC.headerOk || factsC.cites < 1) {
          console.log(`C EXCERPT (first 40 lines — failure evidence, outcome=${factsC.res.frame?.outcome ?? "-"}):`);
          console.log(ex(factsC.content ?? factsC.res.frame?.payload ?? "(no payload)", 40));
        }
        C.check("child finished ok (agent_end, no error/timeout)",
          factsC.okRun,
          `wall=${factsC.res.wall} ms ok=${factsC.run?.ok} note=${JSON.stringify(factsC.run?.note ?? null)} frame=${factsC.res.frame?.outcome ?? "-"}`);
        C.check("payload line 1 = the exact `OKF bundles:` freshness header",
          factsC.headerOk, JSON.stringify(headerLine.slice(0, 160)));
        C.check("payload carries at least one file:line cite (content evidence)",
          factsC.cites >= 1, `cites=${factsC.cites}`);
        C.check("payload is NOT the UNRELATED void edge",
          factsC.nonVoid, JSON.stringify((factsC.content ?? "").slice(0, 80)));
        // ── WIKI markers (the 2026-10-18 router change) — the matched branch
        // hands the CHILD the wiki pipe. The markers live in the SYSTEM PROMPT
        // (the child's payload quotes evidence, it never echoes prompt blocks),
        // so they are asserted on the EXACT builder output the branch runs
        // (same builder + same shortlist call + the live plan/header) plus the
        // obvious negative on the payload: no inline-contract text anywhere.
        const liveHeader = buildOkfFreshnessHeader(
          planC.secondary ? [planC.dominant, planC.secondary] : [planC.dominant]);
        const liveShortlist = shortlistWikiConcepts(planC.dominant, okfQueryTerms(qst.text));
        const wikiPromptC = buildOkfWikiSystemPrompt(planC, liveHeader, liveShortlist);
        C.check("matched-branch prompt = WIKI pipe (SCORED SHORTLIST + whole-body sentence + candidates rule; NO inline contract)",
          wikiPromptC.includes("SCORED SHORTLIST") &&
          wikiPromptC.includes("WHOLE body") &&
          wikiPromptC.includes("Treat it as a CANDIDATES list") &&
          wikiPromptC.includes("never silently pick one") &&
          !wikiPromptC.includes("INLINING CONTRACT") &&
          (liveShortlist.length === 0 || /\d+\. \S.*\(score \d+\.\d+\)/.test(wikiPromptC)),
          `shortlist=${liveShortlist.length} rows ${JSON.stringify(liveShortlist.slice(0, 2))}`);
        const payload = factsC.content ?? "";
        C.check("payload carries NO inline-contract markers (INLINING CONTRACT / verbatim-60 % extract rule gone)",
          !payload.includes("INLINING CONTRACT") && !/60\s?% of (the )?payload/.test(payload),
          payload.slice(0, 80));
        C.finish();
      }
    }
  }
} catch (e) {
  mainErr = e;
  console.log(`FATAL — ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
} finally {
  try {
    rmSync(fixtureDir, { recursive: true, force: true });
  } catch { /* temp fixture best-effort cleanup */ }
}

const totalWall = Date.now() - Date.parse(TEST_WINDOW_START);
if (mainErr || totalFailed) {
  console.log(`\n${totalFailed} SCENARIO(S) FAILED${mainErr ? " + 1 FATAL ERROR" : ""} (wall ${totalWall} ms)`);
  process.exit(1);
}
console.log(`\nALL PASS (okf-agent LIVE nested-chain proof, wall ${totalWall} ms)`);
process.exit(0);