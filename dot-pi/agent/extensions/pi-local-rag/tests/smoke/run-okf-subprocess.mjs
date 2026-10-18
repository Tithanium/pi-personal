#!/usr/bin/env node
/**
 * run-okf-subprocess.mjs — headless pre-check of the Okf-family subprocess
 * (goal v3 PART 5, task 5 STEP 2: `Okf_only_rag` build; since the 2026-10-18
 * consolidation the LIVE profiles are `okf-wiki` + `okf-agent`).
 * Fail-first style: every check is written against the REQUIRED
 * behavior first; the file exits 0 only when all pass.
 *
 * Covers (all unit/headless — NO child spawn, NO network, NO live config):
 *
 *   1. bundle discovery (D1) — dir entries only: file trackedPath entries,
 *      missing paths and okf-less dirs are skipped WITHOUT throwing; bundles
 *      = `<dir>/okf`;
 *   2. dominant-bundle affinity (D2) — deterministic scoreBundleIndexDocs /
 *      rankOkfBundles (order-independence, path tie-break), the pure margin
 *      rule (secondary only at ≥ OKF_SECONDARY_MARGIN of the dominant AND
 *      ≥ OKF_MIN_AFFINITY) and the boundary of OKF_MIN_AFFINITY;
 *   3. UNRELATED edge (D3) — isOkfUnrelated = exact `UNRELATED[.!]*`, plus
 *      planOkfRun's two degraded kinds (no-bundles / unrelated) and the
 *      runSubprocessOkfOnly degraded results (never spawns, ok:false, no
 *      injection);
 *   4. payload freshness header (D4) — bundle path + index.md/log.md
 *      mtime dates, multi-bundle join, missing file tolerated;
 *   5. dispatch mapping (D5) — the EXPORTED pure effectiveSubprocess():
 *      okf-wiki / okf-agent → "Okf" (wins over ragSubprocess), all-grep-full → ragSubprocess,
 *      grep-vector → ragSubprocess (grep5 REMOVED from the picker — fair-
 *      comparison pass); fresh-config default = okf-agent (an Okf-family
 *      surprises), asserted HERMETICALLY in a temp PI_RAG_DIR (the live
 *      ~/.pi/rag/config.json is never read) + the shared effectiveFrom()
 *      reader (null-ragSubprocess parity between hook and status);
 *   6. contract surface — agents/okf-wiki-rag.md loads (frontmatter tools ==
 *      the runtime OKF_TOOLS — read,grep,find,ls, NO bash (finding 6) — no
 *      write/edit/okf_*), prompt/task builders carry the funnel + UNRELATED +
 *      the NO SIZE LIMIT payload line (uncapped fair-comparison pass 2026-10-18)
 *      + the header + the ESCAPED fence (finding 8), and index.ts/
 *      config.ts source scans pin the REAL wiring (dispatch order — finding
 *      5a, effective-before-gate + logged dormant edge — finding 1, truthful
 *      status tag, stale TODO/"unchanged for now" strings GONE);
 *   7. payload budget (finding 3) — capOkfPayload both sides (under =
 *      untouched, over = truncated + marker + note + UTF-8-safe boundary);
 *   8. bundle index scan cap (finding 7) — oversized index.md never read on
 *      the hook loop: score 0 + explanatory note, plan degrades to UNRELATED;
 *   9. REAL-bundle calibration (findings 2 + 5b) — existsSync-gated scoring of
 *      the real fedoo/ANSYS okf/ pair with the 12 suite questions: known
 *      in-topic dominant ≥ 10, unrelated_cooking total < 10 (+ the full
 *      min-in-topic / max-unrelated printout); graceful SKIP line when the
 *      bundles or tests/ab2/questions.json are absent.
 *  10. APPENDED injection options (2026-10-17, append-only picker list) — the
 *      OKF_VARIANT_PROFILES family (okf-wiki, okf-agent — okf-only / okf-inline
 *      REMOVED 2026-10-18), the OKF_VARIANTS registry (labels, tools,
 *      payloadMaxBytes 0 = UNCAPPED on EVERY row — fair-comparison pass
 *      2026-10-18, resolveOkfVariant fallback), the variant prompt
 *      builders' contracts, the deterministic wiki shortlist fixture (TF-IDF
 *      ranking, description capture, zero-overlap → [], determinism, fold
 *      parity), the identity .md files and the index.ts variant wiring.
 *
 * Usage:  node tests/smoke/run-okf-subprocess.mjs
 * Exit 0 = all checks passed.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homedir } from "node:os";

// Pin the global pi the main session runs (runner convention) — needed to
// resolve getAgentDir() for the agents/*.md load below (run-smoke-child.mjs).
const cli = join(homedir(), "AppData", "Roaming", "npm", "node_modules",
  "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
if (!process.env.PI_CLI_PATH && existsSync(cli)) process.env.PI_CLI_PATH = cli;

// HERMETIC: pin the RAG store to a fresh temp dir BEFORE any config import —
// expectations come from defaultConfig()/pure functions, never from the LIVE
// ~/.pi/rag/config.json. Removed again right before exit.
const PI_RAG_TEST_DIR = mkdtempSync(join(tmpdir(), "pi-rag-okf-"));
process.env.PI_RAG_DIR = PI_RAG_TEST_DIR;

const { effectiveSubprocess, effectiveFrom, normalizeRagProfile, defaultConfig, loadConfig, RAG_PROFILES, OKF_VARIANT_PROFILES, DEFAULT_RAG_PROFILE, resolveProfileChoice } =
  await import("../../config.ts");
const {
  OKF_TOOLS, OKF_PAYLOAD_MAX_BYTES, OKF_MIN_AFFINITY, OKF_SECONDARY_MARGIN, OKF_UNRELATED,
  OKF_INDEX_SCAN_CAP, OKF_TRUNCATION_MARKER, OKF_AGENT_TOOLS,
  OKF_VARIANTS, resolveOkfVariant, okfTruncationMarker,
  buildOkfWikiSystemPrompt, foldDiacritics,
  buildOkfAgentFallbackSystemPrompt, buildOkfAgentFallbackTask,
  discoverOkfBundles, okfQueryTerms, countQuestionHits, scoreBundleIndexDocs, rankOkfBundles,
  selectOkfBundlesFromScores, selectOkfBundles, planOkfRun, isOkfUnrelated,
  buildOkfFreshnessHeader, buildOkfTask, capOkfPayload, runSubprocessOkfOnly,
} = await import("../../subprocessOkf.ts");
const { shortlistWikiConcepts, foldNfkd } = await import("../../wikiShortlist.ts");
const { GREP_TOOLS, VECTOR_TOOLS, grepToolsForVariant, buildGrepSystemPrompt } = await import("../../subprocessGrep.ts");
const { loadAgentFile } = await import("../../spawnRagSubagent.ts");
const { getRagDir } = await import("../../store.ts");

const results = [];
let failed = 0;
const check = (name, pass, detail) => {
  results.push(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!pass) failed += 1;
};

// ── fixture: a fake tracked config tree (hermetic — no live corpus needed) ────
const ROOT = mkdtempSync(join(tmpdir(), "pi-rag-okf-tree-"));
const DIR_A = join(ROOT, "CorpusA");
const DIR_B = join(ROOT, "CorpusB");
const FILE_ENTRY = join(ROOT, "loose-file.md");
const DIR_NO_OKF = join(ROOT, "no-okf-here");
const BUNDLE_A = join(DIR_A, "okf");
const BUNDLE_B = join(DIR_B, "okf");
mkdirSync(BUNDLE_A, { recursive: true });
mkdirSync(BUNDLE_B, { recursive: true });
mkdirSync(DIR_NO_OKF, { recursive: true });
writeFileSync(FILE_ENTRY, "just a tracked FILE entry — must be skipped\n");
// Same content in both bundles → equal affinity scores → pure path tie-break.
// 8 bullets so a natural "widget frobnicate" question clears the
// OKF_MIN_AFFINITY floor (≥ 10 length-normalized hits) on BOTH bundles.
const INDEX_BODY = [
  "---", 'okf_version: "0.2"', "---",
  "# Fixture bundle", "",
  ...Array.from({ length: 8 }, (_, i) =>
    `* [Widget frobnication ${i + 1}](/concepts/widgets${i + 1}.md) - widget assembly with frobnicate tuning`),
  "* [Gadget assembly](/concepts/gadgets.md) - gadget calibration steps",
].join("\n");
writeFileSync(join(BUNDLE_A, "index.md"), INDEX_BODY);
writeFileSync(join(BUNDLE_A, "log.md"), "## 2026-01-05\n- captured widgets\n");
writeFileSync(join(BUNDLE_B, "index.md"), INDEX_BODY); // no log.md on purpose
// wiki-shortlist fixture: one ON-topic concept + one off-topic concept in A
// (appended options — reserved index/log.md stay excluded there)
mkdirSync(join(BUNDLE_A, "concepts"), { recursive: true });
writeFileSync(join(BUNDLE_A, "concepts", "widget-assembly.md"),
  ["---", "title: Widget assembly", "description: Frobnicate the widget core before assembly", "tags: [widgets]", "---",
   "", "# Widget assembly", "",
   "The widget core must be frobnicated with care: apply the frobnicate torque",
   "until the widget reports ready, then proceed to gadget calibration steps.", ""].join("\n"));
writeFileSync(join(BUNDLE_A, "concepts", "gadget-calibration.md"),
  ["---", "title: Gadget calibration", "description: Calibrate the gadget after assembly", "---",
   "", "# Gadget calibration", "", "Calibration sweeps the gadget range once assembly finishes.", ""].join("\n"));

// ── 1. bundle discovery (D1) ──────────────────────────────────────────────────
{
  const found = discoverOkfBundles([DIR_A, DIR_B, FILE_ENTRY, DIR_NO_OKF, join(ROOT, "missing")]);
  check("discovery: only okf/ beneath DIRECTORY tracked entries",
    found.length === 2 && found.includes(BUNDLE_A) && found.includes(BUNDLE_B),
    JSON.stringify(found));
  check("discovery: file + missing + okf-less entries skipped, no throw",
    !found.some((p) => p.includes("loose-file") || p.includes("no-okf") || p.includes("missing")));

  const none = discoverOkfBundles([FILE_ENTRY, join(ROOT, "also-missing")]);
  check("discovery: NO bundle for a config with only file/missing entries",
    Array.isArray(none) && none.length === 0, JSON.stringify(none));

  check("discovery: deduplicates repeated tracked paths",
    discoverOkfBundles([DIR_A, DIR_A]).length === 1);

  // Critic finding 10: Windows case/relative variants of ONE path must not
  // enter the ranking twice (raw-string dedupe kept both).
  const caseVariant = discoverOkfBundles([DIR_A, DIR_A.toUpperCase()]);
  check("discovery: dedupe on NORMALIZED path (case variant of the same dir)",
    caseVariant.length === 1, JSON.stringify(caseVariant));

  const real = planOkfRun([FILE_ENTRY, DIR_NO_OKF], "any question at all");
  check("plan: no-bundle config → kind no-bundles (degraded edge)",
    real.kind === "no-bundles" && typeof real.note === "string" && real.note.includes("no okf bundle"),
    JSON.stringify(real));
}

// ── 2. dominant-bundle affinity (D2) ─────────────────────────────────────────
{
  check("terms: stopwords and short tokens dropped, distinct order kept",
    JSON.stringify(okfQueryTerms("How do I frobnicate the widget? widget"))
      === JSON.stringify(["frobnicate", "widget"]),
    JSON.stringify(okfQueryTerms("How do I frobnicate the widget? widget")));

  // Critic finding 2: NFKD + combining-mark strip — `élasticité` must fold to
  // `elasticite`, never mangle to `lasticit` (the old /[^a-z0-9]+/ split).
  check("terms: diacritics folded — élasticité → elasticite (no mangled stub)",
    JSON.stringify(okfQueryTerms("élasticité de la géométrie nonlinéaire"))
      === JSON.stringify(["elasticite", "geometrie", "nonlineaire"]),
    JSON.stringify(okfQueryTerms("élasticité de la géométrie nonlinéaire")));
  check("hits: QUESTION side folded — accented question matches ASCII index",
    (countQuestionHits("comment modéliser l'élasticité", "modeliser elasticite guide").get("modeliser") ?? 0) >= 1 &&
    (countQuestionHits("comment modéliser l'élasticité", "modeliser elasticite guide").get("elasticite") ?? 0) >= 1,
    JSON.stringify([...countQuestionHits("comment modéliser l'élasticité", "modeliser elasticite guide")]));
  check("hits: INDEX side folded — ASCII question matches accented index",
    (countQuestionHits("elasticite nonlinearite", "Élasticité Nonlinéarité du matériau").get("elasticite") ?? 0) >= 1 &&
    (countQuestionHits("elasticite nonlinearite", "Élasticité Nonlinéarité du matériau").get("nonlinearite") ?? 0) >= 1,
    JSON.stringify([...countQuestionHits("elasticite nonlinearite", "Élasticité Nonlinéarité du matériau")]));

  const m = countQuestionHits("assemble the widget", INDEX_BODY);
  check("hits: exact term counted, absent term kept at 0",
    (m.get("widget") ?? 0) >= 1 && (m.get("giraffe") ?? 0) === 0, JSON.stringify([...m]));

  const stem = countQuestionHits("frobnication gadgets", INDEX_BODY);
  check("hits: light stem (≥5-char prefix) matches frobnication/gadgets",
    (stem.get("frobnication") ?? 0) >= 1 && (stem.get("gadgets") ?? 0) >= 1,
    JSON.stringify([...stem]));

  // Smaller index with the SAME single hit must score HIGHER (length
  // normalization is what stops the big index from always winning: the
  // padding text carries no query term, so raw hits are equal at 1).
  const long = "gadget assembly calibration line.\n".repeat(4000) + "widget";
  const small = "widget";
  const [sLong, sSmall] = scoreBundleIndexDocs("widget", [
    { path: "long", text: long },
    { path: "small", text: small },
  ]);
  check("affinity: BM25 length norm — small doc with same hits outscores big",
    sSmall.score > sLong.score, `${sSmall.score.toFixed(3)} vs ${sLong.score.toFixed(3)}`);

  // Determinism: same input → identical selection; input ORDER does not matter
  // (rank sorts score DESC, path ASC — the tie-break).
  const sel1 = selectOkfBundles([BUNDLE_A, BUNDLE_B], "widget frobnicate guide");
  const sel2 = selectOkfBundles([BUNDLE_B, BUNDLE_A], "widget frobnicate guide");
  check("affinity: identical content → deterministic tie → lexicographic path",
    sel1?.dominant === sel2?.dominant && sel1?.dominant === BUNDLE_A,
    `${sel1?.dominant} vs ${sel2?.dominant}`);
  check("affinity: tie at ratio 1.0 ≥ margin → secondary included",
    sel1?.secondary === BUNDLE_B, JSON.stringify(sel1?.secondary));

  // The margin rule, exactly (pure scores — no fs involved).
  const withSecondary = selectOkfBundlesFromScores([
    { path: "d", score: 20 }, { path: "s", score: 14 },
  ]);
  check("margin: runner-up at exactly 70% of dominant → secondary",
    withSecondary?.secondary === "s" && withSecondary?.dominant === "d",
    JSON.stringify(withSecondary?.secondary));
  const belowMargin = selectOkfBundlesFromScores([
    { path: "d", score: 20 }, { path: "s", score: 13.99 },
  ]);
  check("margin: runner-up below 70% → dropped (dominant only)",
    belowMargin?.dominant === "d" && belowMargin?.secondary === undefined,
    JSON.stringify(belowMargin?.secondary));
  const belowFloor = selectOkfBundlesFromScores([
    { path: "d", score: 20 }, { path: "s", score: 9.99 },
  ]);
  check("margin: runner-up below OKF_MIN_AFFINITY never enters (even inside margin)",
    belowFloor?.secondary === undefined, JSON.stringify(belowFloor?.secondary));

  // Threshold boundary semantics: `< OKF_MIN_AFFINITY` = nothing relevant.
  const atFloors = selectOkfBundlesFromScores([{ path: "d", score: OKF_MIN_AFFINITY }]);
  const justBelow = selectOkfBundlesFromScores([{ path: "d", score: OKF_MIN_AFFINITY - 0.01 }]);
  check(`threshold: score == ${OKF_MIN_AFFINITY} is runnable, just below is UNRELATED`,
    atFloors?.dominant === "d" && justBelow === undefined,
    JSON.stringify({ atFloors, justBelow }));
  check("threshold constants pinned (documented calibration)",
    OKF_MIN_AFFINITY === 10 && OKF_SECONDARY_MARGIN === 0.7,
    `MIN=${OKF_MIN_AFFINITY} MARGIN=${OKF_SECONDARY_MARGIN}`);
}

// ── 3. UNRELATED edge (D3) ────────────────────────────────────────────────────
{
  check("void predicate: exact UNRELATED accepted (case/punct tolerant)",
    isOkfUnrelated("UNRELATED") && isOkfUnrelated("  unrelated.  ") &&
    isOkfUnrelated("UNRELATED!!") && OKF_UNRELATED.test("U N R E L A T E D".replace(/ /g, "")));
  check("void predicate: prose around it is NOT a void",
    !isOkfUnrelated("UNRELATED — see log.md") && !isOkfUnrelated("not UNRELATED"),
    "«UNRELATED — see log.md» must stay a real payload");

  const plan = planOkfRun([DIR_A, DIR_B], "zoological sludge accounting paradigms");
  check("plan: bundles exist but nothing relevant → kind unrelated (no spawn)",
    plan.kind === "unrelated" && plan.note.includes("UNRELATED edge"),
    JSON.stringify(plan).slice(0, 160));

  // Degraded entry points: NEVER spawn (no ctx.ui needed), ok:false, note set.
  const ctx = {};
  const degraded = await runSubprocessOkfOnly({
    prompt: "anything", ctx, trackedPaths: [FILE_ENTRY], timeoutMs: 1000,
  });
  check("runSubprocessOkfOnly: no bundles → ok:false, null content, explanatory note",
    degraded.ok === false && degraded.content === null &&
    (degraded.note ?? "").includes("no okf bundle"),
    JSON.stringify({ ok: degraded.ok, note: degraded.note }));
  const degraded2 = await runSubprocessOkfOnly({
    prompt: "zoological sludge accounting paradigms", ctx, trackedPaths: [DIR_A, DIR_B], timeoutMs: 1000,
  });
  check("runSubprocessOkfOnly: nothing relevant → ok:false UNRELATED edge (no spawn)",
    degraded2.ok === false && degraded2.content === null &&
    (degraded2.note ?? "").includes("UNRELATED edge"),
    JSON.stringify({ ok: degraded2.ok, note: degraded2.note }));
}

// ── 4. payload freshness header (D4) ─────────────────────────────────────────
{
  const header = buildOkfFreshnessHeader([BUNDLE_A, BUNDLE_B]);
  check("header: one line carrying both bundle paths",
    !header.includes("\n") && header.startsWith("OKF bundles: ") &&
    header.includes(BUNDLE_A) && header.includes(BUNDLE_B),
    header);
  check("header: index.md + log.md mtime dates per bundle (YYYY-MM-DD)",
    /index\.md \d{4}-\d{2}-\d{2}/.test(header) && /log\.md \d{4}-\d{2}-\d{2}/.test(header),
    header);
  check("header: bundle without log.md → \"log.md unknown\", never throws",
    buildOkfFreshnessHeader([BUNDLE_B]).includes("log.md unknown") &&
    buildOkfFreshnessHeader([BUNDLE_B]).includes(BUNDLE_B),
    buildOkfFreshnessHeader([BUNDLE_B]));
}

// ── 5. dispatch mapping (D5) ─────────────────────────────────────────────────
{
  check("dispatch: REMOVED raw names never force Okf (okf-only / okf-inline left the family)",
    effectiveSubprocess("okf-only", "A") === "G" &&   // legacy A → silent-pass family, normalized to G
    effectiveSubprocess("okf-inline", "S") === "S");
  check("dispatch: okf-wiki WINS over any ragSubprocess value (profile precedence)",
    effectiveSubprocess("okf-wiki", "A") === "Okf" &&
    effectiveSubprocess("okf-wiki", "EF") === "Okf" &&
    effectiveSubprocess("okf-wiki", "S") === "Okf");
  check("dispatch: all-grep-full → ragSubprocess (G-family keeps the configured process — legacy D renamed G, same process)",
    effectiveSubprocess("all-grep-full", "D") === "G" &&
    effectiveSubprocess("all-grep-full", "G") === "G");

  // Consolidation 2026-10-18: the Okf family is EXACTLY okf-wiki + okf-agent
  // (okf-only / okf-inline rows removed from picker + registry).
  check("dispatch: okf-wiki / okf-agent → Okf (family wins over ragSubprocess)",
    effectiveSubprocess("okf-wiki", "D") === "Okf" &&
    effectiveSubprocess("okf-agent", "S") === "Okf" &&
    effectiveSubprocess("okf-agent", "A") === "Okf");
  // Spec pin (a) — the okf-agent ROUTER joins the family on both readers.
  check("dispatch: okf-agent → Okf (router profile joins the Okf family)",
    effectiveSubprocess("okf-agent", "D") === "Okf" &&
    effectiveSubprocess("okf-agent", "S") === "Okf" &&
    effectiveFrom({ ragProfile: "okf-agent", ragSubprocess: null }).effective === "Okf");
  check("shared reader: both LIVE Okf profiles → Okf on hook AND status (single source)",
    effectiveFrom({ ragProfile: "okf-wiki", ragSubprocess: "D" }).effective === "Okf" &&
    effectiveFrom({ ragProfile: "okf-agent", ragSubprocess: null }).effective === "Okf");
  // PICKER CLEANUP 2026-10-18: the all-grep row is GONE — the picker holds the
  // 4 rows [okf-wiki, okf-agent, all-grep-full, grep-vector]; [1] is the
  // okf-agent router (still DEFAULT_RAG_PROFILE).
  check("picker: exactly 4 rows in order (okf-wiki, okf-agent, all-grep-full, grep-vector); [1] = okf-agent",
    RAG_PROFILES[0].name === "okf-wiki" && RAG_PROFILES[1].name === "okf-agent" &&
    RAG_PROFILES[2].name === "all-grep-full" && RAG_PROFILES[3].name === "grep-vector" &&
    RAG_PROFILES.length === 4 &&
    DEFAULT_RAG_PROFILE === "okf-agent");

  // Critic finding 4 — ONE shared reader: the hook dispatch and the /rag
  // status row both derive through effectiveFrom(config) (profile-normalize +
  // normalizeRagSubprocess back-compat + effectiveSubprocess), so a hand-edited
  // `"ragSubprocess": null` can never show status `null` vs hook "G" (the
  // PART 4 step-3 normalized default).
  check("shared reader: okf-wiki wins for BOTH hook and status (single source)",
    effectiveFrom({ ragProfile: "okf-wiki", ragSubprocess: "D" }).effective === "Okf" &&
    effectiveFrom({ ragProfile: "all-grep-full", ragSubprocess: "D" }).effective === "G");
  check("shared reader: hand-edited ragSubprocess null → \"G\" on both sites (no null/G divergence)",
    effectiveFrom({ ragProfile: "all-grep-full", ragSubprocess: null }).effective === "G" &&
    effectiveFrom({ ragProfile: "okf-wiki", ragSubprocess: null }).effective === "Okf",
    JSON.stringify(effectiveFrom({ ragProfile: "all-grep-full", ragSubprocess: null })));

  const fresh = normalizeRagProfile(undefined);
  check("fresh config: default profile okf-agent without warning (no fallback flag)",
    fresh.profile === "okf-agent" && fresh.fellBack === false &&
    fresh.profile === DEFAULT_RAG_PROFILE,
    JSON.stringify(fresh));
  check("loadConfig hermetic: resolves inside the temp PI_RAG_DIR (never live ~/.pi/rag)",
    getRagDir() === PI_RAG_TEST_DIR, getRagDir());
  const cfg = loadConfig();
  check("fresh config: loadConfig fills ragProfile default → effective = Okf (okf-agent is the default)",
    cfg.ragProfile === defaultConfig().ragProfile &&
    effectiveSubprocess(normalizeRagProfile(cfg.ragProfile).profile, cfg.ragSubprocess) === "Okf",
    JSON.stringify({ ragProfile: cfg.ragProfile, ragSubprocess: cfg.ragSubprocess }));
  check("RAG_PROFILES = the 4-row picker list (exact order — okf-only/okf-inline/all-grep rows REMOVED)",
    JSON.stringify(RAG_PROFILES.map((p) => p.name)) ===
    JSON.stringify(["okf-wiki", "okf-agent", "all-grep-full", "grep-vector"]),
    JSON.stringify(RAG_PROFILES));
  // Spec pin (c) — appended rows must live at the END (append-only contract).
  check("append-only: okf-agent + all-grep-full + grep-vector rows pinned at the END (labels)",
    RAG_PROFILES[RAG_PROFILES.length - 3].name === "okf-agent" &&
    RAG_PROFILES[RAG_PROFILES.length - 3].label === "Okf agent - router: wiki first + grep fallback [78%/99% · 1.7m/4.1m · 65k/120k]" &&
    RAG_PROFILES[RAG_PROFILES.length - 2].name === "all-grep-full" &&
    RAG_PROFILES[RAG_PROFILES.length - 2].label === "All greps full - no cap, completeness first [99% · 4.1m · 120k]" &&
    RAG_PROFILES[RAG_PROFILES.length - 1].name === "grep-vector" &&
    RAG_PROFILES[RAG_PROFILES.length - 1].label === "Grep + rag vector - hybrid DB search [88% · 2.6m · 98k]",
    JSON.stringify(RAG_PROFILES.slice(-3)));
  check("live Okf profiles normalize WITHOUT fallback (membership-based validation, any case)",
    normalizeRagProfile("okf-wiki").profile === "okf-wiki" && normalizeRagProfile("okf-wiki").fellBack === false &&
    normalizeRagProfile("OKF-AGENT").profile === "okf-agent" && normalizeRagProfile("OKF-AGENT").fellBack === false &&
    OKF_VARIANT_PROFILES.has("okf-wiki") && OKF_VARIANT_PROFILES.has("okf-agent") &&
    !OKF_VARIANT_PROFILES.has("okf-inline") && !OKF_VARIANT_PROFILES.has("okf-only"),
    JSON.stringify([...OKF_VARIANT_PROFILES]));
  // Removed names are INVALID stored values now: ONE fallback (fellBack=true)
  // to the okf-agent DEFAULT — whose dispatch path is "Okf" — never a silent
  // pass and never a throw (semantics converted with the row removal).
  check("removed profiles: okf-only / okf-inline → DEFAULT okf-agent + fellBack, effective = Okf",
    ["okf-only", "okf-inline"].every((n) =>
      normalizeRagProfile(n).profile === DEFAULT_RAG_PROFILE &&
      normalizeRagProfile(n).fellBack === true &&
      effectiveSubprocess(normalizeRagProfile(n).profile, "D") === "Okf"),
    JSON.stringify([normalizeRagProfile("okf-only"), normalizeRagProfile("okf-inline")]));
  // all-grep-full / grep-vector are G-FAMILY profiles: NOT Okf-owned, normalize
  // without fallback, and effectiveSubprocess routes them to ragSubprocess.
  check("all-grep-full + grep-vector: G-family, normalize, dispatch to ragSubprocess; VECTOR belt correct",
    !OKF_VARIANT_PROFILES.has("all-grep-full") && !OKF_VARIANT_PROFILES.has("grep-vector") &&
    normalizeRagProfile("ALL-GREP-FULL").profile === "all-grep-full" &&
    normalizeRagProfile("ALL-GREP-FULL").fellBack === false &&
    normalizeRagProfile("GREP-VECTOR").profile === "grep-vector" &&
    normalizeRagProfile("GREP-VECTOR").fellBack === false &&
    effectiveSubprocess("all-grep-full", "D") === "G" &&
    effectiveSubprocess("all-grep-full", "S") === "S" &&
    effectiveSubprocess("grep-vector", "D") === "G" &&
    effectiveSubprocess("grep-vector", "S") === "S",
    JSON.stringify({
      normalizeFull: normalizeRagProfile("ALL-GREP-FULL"),
      normalizeVec: normalizeRagProfile("GREP-VECTOR"),
      eff: [effectiveSubprocess("all-grep-full", "D"), effectiveSubprocess("grep-vector", "D")],
    }));
  // grep-vector tool belt: rag_query/rag_expand ADDED, classic G belt unchanged.
  check("grepToolsForVariant: grep-vector → read,grep,find,ls,bash,rag_query,rag_expand; others → classic GREP_TOOLS",
    grepToolsForVariant("grep-vector").join(",") === "read,grep,find,ls,bash,rag_query,rag_expand" &&
    grepToolsForVariant("all-grep-full").join(",") === "read,grep,find,ls,bash" &&
    grepToolsForVariant("all-grep").join(",") === "read,grep,find,ls,bash" &&
    grepToolsForVariant(undefined).join(",") === "read,grep,find,ls,bash" &&
    VECTOR_TOOLS.length === GREP_TOOLS.length + 2,
    JSON.stringify({ vec: VECTOR_TOOLS, classic: GREP_TOOLS }));
  // Prompt annexes: VECTOR/FULL only for their own variant, never classic.
  check("buildGrepSystemPrompt annex isolation: VECTOR MODE / FULL MODE only on their variant",
    buildGrepSystemPrompt([DIR_A], "grep-vector").includes("VECTOR MODE") &&
    buildGrepSystemPrompt([DIR_A], "grep-vector").includes("rag_query") &&
    buildGrepSystemPrompt([DIR_A], "grep-vector").includes("NO SIZE LIMIT") &&
    !buildGrepSystemPrompt([DIR_A], "grep-vector").includes("FULL MODE") &&
    buildGrepSystemPrompt([DIR_A], "all-grep-full").includes("FULL MODE") &&
    !buildGrepSystemPrompt([DIR_A], "all-grep-full").includes("VECTOR MODE") &&
    !buildGrepSystemPrompt([DIR_A], "all-grep-full").includes("rag_query") &&
    !buildGrepSystemPrompt([DIR_A]).includes("FULL MODE") &&
    !buildGrepSystemPrompt([DIR_A]).includes("VECTOR MODE") &&
    buildGrepSystemPrompt([DIR_A]).includes("NO SIZE LIMIT"),
    JSON.stringify({
      classic: buildGrepSystemPrompt([DIR_A]).length,
      vec: buildGrepSystemPrompt([DIR_A], "grep-vector").length,
      full: buildGrepSystemPrompt([DIR_A], "all-grep-full").length,
    }));
}

// ── 6. contract surface (agent file, prompt, wiring source scans) ────────────
{
  let agent = null;
  try {
    agent = loadAgentFile("okf-wiki-rag.md");
  } catch (err) {
    check("agents/okf-wiki-rag.md loads via the child loader", false, String(err));
  }
  if (agent) {
    const tools = agent.tools.join(",");
    check("agents/okf-wiki-rag.md loads (frontmatter + body) — okf-only-rag.md DELETED with its profile",
      tools.length > 0 && agent.filePath.endsWith(join("agents", "okf-wiki-rag.md")) &&
      agent.systemPrompt.length > 500, `tools=[${tools}] body=${agent.systemPrompt.length}B`);
    check("agent tools = runtime OKF_TOOLS read,grep,find,ls — NO bash (finding 6; G unchanged)",
      tools === "read,grep,find,ls" && OKF_TOOLS.join(",") === tools &&
      GREP_TOOLS.join(",") === "read,grep,find,ls,bash", tools);
    check("agent is read-only: no write/edit/okf_* / rag_* in the allowlist",
      !/(^|,)(write|edit|okf_\w+|rag_\w+)(,|$)/.test(tools), tools);
    check("agent body states the read-only + UNRELATED contract",
      agent.systemPrompt.includes("READ-ONLY") &&
      agent.systemPrompt.includes("UNRELATED") &&
      agent.systemPrompt.toLowerCase().includes("funnel"));
  }

  // The okf-only / okf-inline PROMPT-contract blocks left with their builders
  // (consolidated 2026-10-18): BOTH live profiles now render the wiki pipe
  // (pinned in section 10 below). The SHARED task contract still applies.
  check("payload budget const pinned — OKF_PAYLOAD_MAX_BYTES kept at 10 KB",
    OKF_PAYLOAD_MAX_BYTES === 10 * 1024, String(OKF_PAYLOAD_MAX_BYTES));
  const task = buildOkfTask("how do I frobnicate?");
  check("task: user prompt verbatim (heredoc) + payload/UNRELATED terms",
    task.includes("<<<PROMPT") && task.includes("how do I frobnicate?") &&
    task.includes("UNRELATED"), JSON.stringify(task.slice(0, 80)));

  // Critic finding 8 — HOSTILE fixture: inner fence-line lookalikes must be
  // escaped (U+200B appended) so exactly ONE real opener/closer each survives.
  const hostile = ["line one", "PROMPT", "<<<PROMPT", ">>>", "line two"].join("\n");
  const hostileTask = buildOkfTask(hostile);
  const hostileLines = hostileTask.split("\n");
  check("task: hostile inner fence lines escaped — exactly ONE real fence each survives",
    hostileLines.filter((l) => l === "PROMPT").length === 1 &&
    hostileLines.filter((l) => l === "<<<PROMPT").length === 1 &&
    hostileLines.filter((l) => l === ">>>").length === 1 &&
    hostileLines.filter((l) => l === "PROMPT\u200B").length === 1 &&
    hostileLines.filter((l) => l === "<<<PROMPT\u200B").length === 1 &&
    hostileLines.filter((l) => l === ">>>\u200B").length === 1,
    JSON.stringify(hostileLines));
  check("task: escaped fence lines keep their text (only a ZWSP appended)",
    hostileTask.includes("line one") && hostileTask.includes("line two") &&
    hostileTask.includes("PROMPT\u200B"), JSON.stringify(hostileTask.slice(0, 120)));

  // The tested pieces must be the ones index.ts ACTUALLY wires (source scan —
  // index.ts cannot be imported headless: direct type-strip import fails on
  // './db.ts' named exports).
  const indexSrc = readFileSync(new URL("../../index.ts", import.meta.url), "utf-8");
  check("index.ts wires runSubprocessOkfOnly behind the Okf profile branch",
    indexSrc.includes("runSubprocessOkfOnly(") &&
    indexSrc.includes('effective === "Okf"') &&
    indexSrc.includes("effectiveFrom(config)"),
    "index.ts source");
  check("index.ts kill-switch covers the OKF profile (no fallthrough to legacy path)",
    indexSrc.includes('if (sub === "S" || sub === "G" || effective === "Okf") return;'),
    "index.ts source");
  check("index.ts status row composes the SHARED status tag (truthful /rag status)",
    indexSrc.includes("const subTag = buildSubprocessStatusTag(config)") &&
    indexSrc.includes("${subTag}"), "index.ts source");

  // Critic findings 1 + 5a — DISPATCH ORDER, not just strings.
  const gateAt = indexSrc.indexOf("if (config.ragSubagentHookBlocking === true");
  const dispatchAt = indexSrc.indexOf("const dispatch = effectiveFrom(config)");
  check("find.1: effective dispatch computed BEFORE the blocking gate",
    dispatchAt !== -1 && gateAt !== -1 && dispatchAt < gateAt,
    `dispatch@${dispatchAt} gate@${gateAt}`);
  // FOOTER move (user decision): the dormant outcome is NO LONGER a prompt-
  // zone stderr write — it is ONE ctx.ui.setStatus line whose text is built by
  // buildRagStatusText({ kind: "inactive", … }) and rendered in the pi footer.
  // The ordering intent is UNCHANGED: the setStatus + return sit BEFORE the
  // blocking gate, and the legacy write is gone (never legacy).
  const dormantStatusAt = indexSrc.indexOf(
    'setStatusSafe(buildRagStatusText({ kind: "inactive"');
  const dormantReturnAt = dormantStatusAt === -1 ? -1 : indexSrc.indexOf("return;", dormantStatusAt);
  const legacyDormantGone = !indexSrc.includes("[rag] okf-only profile inactive");
  check("find.1: Okf profile + blocking off → ONE footer setStatus (kind inactive) + return BEFORE the gate (never legacy)",
    dormantStatusAt !== -1 && dormantReturnAt !== -1 && dormantReturnAt < gateAt && legacyDormantGone,
    `status@${dormantStatusAt} return@${dormantReturnAt} gate@${gateAt} legacyGone=${legacyDormantGone}`);
  // FIX ROUND finding 5 — the REASON must never be blankable: content pin on
  // the exact dormant reason string ("" or a dropped reason fails here).
  check("find.1: okf dormant REASON pinned verbatim — reason must not be blanked (profile-dynamic template, 2026-10-17)",
    indexSrc.includes('reason: `${dispatch.profile} profile inactive (ragSubagentHookBlocking=false)'),
    "index.ts source");
  const okfBranchAt = indexSrc.indexOf('if (effective === "Okf")');
  const dBranchAt = indexSrc.indexOf('else if (sub === "G")');
  check("find.5a: profile precedence dead-code guard — Okf branch BEFORE the G branch",
    okfBranchAt !== -1 && dBranchAt !== -1 && okfBranchAt < dBranchAt,
    `okf@${okfBranchAt} d@${dBranchAt}`);
  check("index.ts TODO dispatch marker GONE (replaced by the real branch)",
    !indexSrc.includes("TODO(goal v3 PART 5, task 4)"), "index.ts source");
  const configSrc = readFileSync(new URL("../../config.ts", import.meta.url), "utf-8");
  check("config.ts: stale 'dispatch unchanged for now' success line GONE",
    !configSrc.includes("dispatch unchanged for now"), "config.ts source");
  check("config.ts: effectiveSubprocess mapping exported (legacy A/B/C/EF/D → G inside)",
    configSrc.includes("export function effectiveSubprocess("), "config.ts source");
  check("config.ts: shared effectiveFrom + status tag carry the (hook inactive) marker",
    configSrc.includes("export function effectiveFrom(") &&
    configSrc.includes("export function buildSubprocessStatusTag(") &&
    configSrc.includes('" (hook inactive)"'), "config.ts source");
}

// ── 7. payload budget ENFORCED (finding 3) ─────────────────────────────────
{
  const under = "x".repeat(OKF_PAYLOAD_MAX_BYTES - 10);
  const rUnder = capOkfPayload(under);
  check("cap: payload UNDER the cap returned untouched (no note, not truncated)",
    rUnder.content === under && rUnder.truncated === false && rUnder.note === undefined,
    JSON.stringify({ len: rUnder.content.length, truncated: rUnder.truncated }));

  const over = "y".repeat(OKF_PAYLOAD_MAX_BYTES + 5000);
  const rOver = capOkfPayload(over);
  check("cap: payload OVER the cap truncated + marker + note + ≤ 10 KB",
    rOver.truncated === true && rOver.content.endsWith(OKF_TRUNCATION_MARKER) &&
    Buffer.byteLength(rOver.content, "utf-8") <= OKF_PAYLOAD_MAX_BYTES &&
    typeof rOver.note === "string" && rOver.note.includes("truncated") &&
    rOver.note.includes(String(OKF_PAYLOAD_MAX_BYTES)) && rOver.note.includes(String(over.length)),
    JSON.stringify({ bytes: Buffer.byteLength(rOver.content, "utf-8"), note: rOver.note }));

  // UTF-8-safe boundary: the cut point (budget) falls in the middle of the
  // first 3-byte char; the whole input MUST exceed the cap.
  const budget = OKF_PAYLOAD_MAX_BYTES - Buffer.byteLength(OKF_TRUNCATION_MARKER, "utf-8");
  const straddle = "a".repeat(budget - 1) + "中".repeat(64);
  const rStraddle = capOkfPayload(straddle);
  check("cap: multi-byte cut at a UTF-8-safe boundary (no U+FFFD, no overrun)",
    !rStraddle.content.includes("\uFFFD") && rStraddle.content.endsWith(OKF_TRUNCATION_MARKER) &&
    Buffer.byteLength(rStraddle.content, "utf-8") <= OKF_PAYLOAD_MAX_BYTES,
    JSON.stringify({ bytes: Buffer.byteLength(rStraddle.content, "utf-8") }));

  const okfSrc = readFileSync(new URL("../../subprocessOkf.ts", import.meta.url), "utf-8");
  check("wiring: runSubprocessOkfOnly ENFORCES the variant cap on the runner content (not just asserted)",
    okfSrc.includes("capOkfPayload(run.content, variant.payloadMaxBytes)") &&
    okfSrc.includes("OKF_PAYLOAD_MAX_BYTES = 10 * 1024"), "subprocessOkf.ts source");
  // okf-agent additions — cap GUARDED (0 = uncapped) + BRANCH-DEPENDENT
  // stall: the fallback router branch (nested grep-all-rag subagent, silent
  // for the whole nested run) uses watchdog = hard cap; the matched branch
  // and every other variant keep the shared family formula.
  const stallCompact = okfSrc.replace(/\s+/g, "");
  check("wiring: okf-agent UNCAPPED guard (payloadMaxBytes 0 → cap skipped) + BRANCH-DEPENDENT stallMs (fallback = timeoutMs, matched + others = family formula)",
    okfSrc.includes("if (variant.payloadMaxBytes <= 0) return run;") &&
    stallCompact.includes(
      'stallMs:variant.profile==="okf-agent"&&plan.kind!=="run"' +
      "?opts.timeoutMs" +
      ":Math.min(120_000,Math.max(45_000,Math.floor(opts.timeoutMs/4)))") &&
    // exactly one stallMs assignment (the fixed spot), no unguarded `? timeoutMs` arm
    okfSrc.match(/stallMs:/g)?.length === 1 &&
    !stallCompact.includes('stallMs:variant.profile==="okf-agent"?opts.timeoutMs'),
    "subprocessOkf.ts source");
}

// ── 8. bundle index scan CAP on the hook event loop (finding 7) ─────────────
{
  check("scan cap: OKF_INDEX_SCAN_CAP pinned at 16 KB", OKF_INDEX_SCAN_CAP === 16 * 1024,
    String(OKF_INDEX_SCAN_CAP));
  const bigCorpus = join(ROOT, "BigCorpus");
  const bigBundle = join(bigCorpus, "okf");
  mkdirSync(bigBundle, { recursive: true });
  writeFileSync(join(bigBundle, "index.md"),
    "* [Widget frobnication](/concepts/widgets.md) - widget assembly\n".padEnd(OKF_INDEX_SCAN_CAP + 2048, "f"));
  const ranked = rankOkfBundles([bigBundle], "widget frobnicate guide");
  check("scan cap: oversized index.md NOT read — scored 0 with explanatory note",
    ranked.length === 1 && ranked[0].score === 0 &&
    typeof ranked[0].note === "string" && ranked[0].note.includes("scan cap"),
    JSON.stringify(ranked));
  const bigPlan = planOkfRun([bigCorpus], "widget frobnicate guide");
  check("scan cap: oversize-only config degrades to the UNRELATED edge, note carried",
    bigPlan.kind === "unrelated" && bigPlan.note.includes("scan cap"),
    JSON.stringify(bigPlan).slice(0, 220));
}

// ── 9. REAL-bundle calibration on the 12 suite questions (findings 2 + 5b) ──
{
  const suitePath = new URL("../ab2/questions.json", import.meta.url);
  const corporaRoots = [
    "C:/Users/connessn/Datas/02_RECHERCHE/00_Biblio/Doc_tech_fedoo",
    "C:/Users/connessn/Datas/02_RECHERCHE/00_Biblio/Doc_tech_ANSYS",
  ];
  if (!existsSync(suitePath)) {
    console.log("SKIP  real-bundle calibration — tests/ab2/questions.json absent");
  } else {
    const suite = JSON.parse(readFileSync(suitePath, "utf-8"));
    const roots = Object.values(suite.corpora ?? {}).length
      ? Object.values(suite.corpora)
      : corporaRoots;
    const bundles = roots.map((p) => join(p, "okf")).filter((p) => existsSync(join(p, "index.md")));
    if (!bundles.length || !(suite.questions ?? []).length) {
      console.log("SKIP  real-bundle calibration — fedoo/ANSYS okf bundles or suite questions absent");
    } else {
      const rows = [];
      for (const qq of suite.questions) {
        const scores = rankOkfBundles(bundles, qq.text);
        rows.push({
          id: qq.id,
          corpus: qq.corpus,
          dominant: scores[0]?.score ?? 0,
          total: scores.reduce((s, x) => s + x.score, 0),
        });
      }
      const inTopic = rows.filter((r) => r.corpus !== "unrelated");
      const unrel = rows.filter((r) => r.corpus === "unrelated");
      const minIn = Math.min(...inTopic.map((r) => r.dominant));
      const maxUnDom = Math.max(...unrel.map((r) => r.dominant));
      const maxUnTot = Math.max(...unrel.map((r) => r.total));
      console.log(`CALIBRATION real okf pair × ${rows.length} suite questions:` +
        ` min in-topic dominant=${minIn.toFixed(2)}` +
        ` · max unrelated dominant=${maxUnDom.toFixed(2)}` +
        ` · max unrelated total=${maxUnTot.toFixed(2)}` +
        ` · OKF_MIN_AFFINITY=${OKF_MIN_AFFINITY}`);
      for (const r of rows) {
        console.log(`  ${String(r.id).padEnd(26)} dom=${r.dominant.toFixed(2)}  total=${r.total.toFixed(2)}`);
      }
      const rmesh = rows.find((r) => r.id === "fedoo_rectangle_mesh");
      const cook = rows.find((r) => r.id === "unrelated_cooking");
      check("find.5b: REAL fedoo_rectangle_mesh dominant ≥ OKF_MIN_AFFINITY (diacritic-fold calibration)",
        !!rmesh && rmesh.dominant >= OKF_MIN_AFFINITY,
        rmesh ? `dom=${rmesh.dominant.toFixed(2)}` : "question missing");
      check("find.5b: REAL unrelated_cooking TOTAL < OKF_MIN_AFFINITY",
        !!cook && cook.total < OKF_MIN_AFFINITY,
        cook ? `total=${cook.total.toFixed(2)}` : "question missing");
      check("find.2: ALL in-topic dominants ≥ 10 AND unrelated totals < 10 (floor 10 keeps headroom)",
        minIn >= OKF_MIN_AFFINITY && maxUnTot < OKF_MIN_AFFINITY,
        `minIn=${minIn.toFixed(2)} maxUnTot=${maxUnTot.toFixed(2)}`);
    }
  }
}

// ── 10. APPENDED injection options (2026-10-17) — registry/prompts/agents ──
{
  check("variants: registry holds EXACTLY the 2 surviving profiles (okf-only + okf-inline rows DELETED 2026-10-18)",
    JSON.stringify(Object.keys(OKF_VARIANTS).sort()) === JSON.stringify(["okf-agent", "okf-wiki"]) &&
    OKF_VARIANTS["okf-wiki"].label === "rag-okf-wiki" &&
    OKF_VARIANTS["okf-wiki"].tools.join(",") === "read,grep,find,ls" &&
    OKF_VARIANTS["okf-wiki"].payloadMaxBytes === 0,
    JSON.stringify(Object.keys(OKF_VARIANTS)));
  check("variants: payload caps ALL REMOVED — payloadMaxBytes 0 (UNCAPPED) on every row (fair-comparison pass 2026-10-18)",
    OKF_VARIANTS["okf-wiki"].payloadMaxBytes === 0 &&
    OKF_VARIANTS["okf-agent"].payloadMaxBytes === 0);
  // okf-agent router row: UNCAPPED (payloadMaxBytes 0) + a SEPARATE tools
  // array (never the OKF_TOOLS reference — it carries the `subagent` tool).
  check("variants: okf-agent row — rag-okf-agent label, router tools, payloadMaxBytes 0 = UNCAPPED",
    OKF_VARIANTS["okf-agent"].label === "rag-okf-agent" &&
    OKF_VARIANTS["okf-agent"].tools.join(",") === "read,grep,find,ls,subagent" &&
    OKF_AGENT_TOOLS !== OKF_TOOLS && OKF_VARIANTS["okf-agent"].tools === OKF_AGENT_TOOLS &&
    OKF_VARIANTS["okf-agent"].payloadMaxBytes === 0,
    JSON.stringify(OKF_VARIANTS["okf-agent"]));
  check("variants: resolveOkfVariant never throws — unknown / absent → okf-wiki fallback",
    resolveOkfVariant("bogus").profile === "okf-wiki" &&
    resolveOkfVariant(undefined).profile === "okf-wiki");
  // Spec pin (ii) — the exact registry surface the router relies on: labels
  // per live profile, bogus → wiki fallback, EVERY row UNCAPPED (0).
  check("variants: resolveOkfVariant('okf-wiki'|'okf-agent'|'bogus') → rag-okf-wiki / rag-okf-agent / (wiki fallback), payloadMaxBytes 0 on all",
    resolveOkfVariant("okf-wiki").label === "rag-okf-wiki" &&
    resolveOkfVariant("okf-agent").label === "rag-okf-agent" &&
    resolveOkfVariant("bogus").label === "rag-okf-wiki" &&
    ["okf-wiki", "okf-agent", "bogus"].every((n) => resolveOkfVariant(n).payloadMaxBytes === 0),
    JSON.stringify([resolveOkfVariant("okf-wiki"), resolveOkfVariant("okf-agent"), resolveOkfVariant("bogus")]));
  // Spec pin (i) — ROUTER WIKI-FIRST: ONE prompt branch renders the wiki pipe
  // for BOTH profiles, and the deleted inline/strict builders never appear.
  const okfSrcNow = readFileSync(new URL("../../subprocessOkf.ts", import.meta.url), "utf-8");
  check("router wiki-first: dual-profile branch present + buildOkfInlineSystemPrompt/buildOkfSystemPrompt GONE",
    okfSrcNow.includes('variant.profile === "okf-wiki" || variant.profile === "okf-agent"') &&
    !okfSrcNow.includes("buildOkfInlineSystemPrompt") &&
    !okfSrcNow.includes("buildOkfSystemPrompt"),
    "subprocessOkf.ts source");
  check("cap marker: okfTruncationMarker(10 KB) === the original byte-identical string",
    okfTruncationMarker(OKF_PAYLOAD_MAX_BYTES) === OKF_TRUNCATION_MARKER &&
    OKF_TRUNCATION_MARKER.includes("truncated to 10 KB"));
  // capOkfPayload pinned at the FUNCTION level with an explicit 16 KB budget:
  // the registry rows are UNCAPPED (0), so the wiki row no longer supplies it.
  const r16 = capOkfPayload("z".repeat(17 * 1024), 16 * 1024);
  check("cap: capOkfPayload ENFORCED at an explicit 16 KB budget with the matching marker ('truncated to 16 KB')",
    r16.truncated && r16.note.includes("truncated to 16 KB") &&
    Buffer.byteLength(r16.content, "utf-8") <= 16 * 1024 &&
    r16.content.endsWith(okfTruncationMarker(16 * 1024)));

  // profile reducer accepts the appended names with the truthfulness line
  const wikiSet = resolveProfileChoice("okf-wiki", "all-grep-full");
  const legacyErr = resolveProfileChoice("all-grep", "okf-wiki");
  check("profile: appended okf-wiki accepted → set + Okf-family dispatch line",
    wikiSet.kind === "set" && wikiSet.profile === "okf-wiki" && wikiSet.line.includes("variant okf-wiki"),
    JSON.stringify(wikiSet));
  // PICKER CLEANUP 2026-10-18: the all-grep row is GONE — a legacy SPELLING is
  // an invalid pick (4-name error line); a STORED legacy value is caught
  // separately by normalizeRagProfile → fellBack=true → okf-agent (fallback
  // check below).
  check("profile: legacy all-grep → INVALID pick, error lists the 4 live names (row removed 2026-10-18)",
    legacyErr.kind === "error" &&
    legacyErr.line.includes('invalid subagent profile "all-grep"') &&
    ["okf-wiki", "okf-agent", "all-grep-full", "grep-vector"].every((n) => legacyErr.line.includes(n)),
    JSON.stringify(legacyErr));
  const badPick = resolveProfileChoice("okf-missing", "okf-agent");
  check("profile: unknown option → error listing EVERY current name (the 4 live profiles)",
    badPick.kind === "error" &&
    badPick.line.includes("valid: okf-wiki, okf-agent, all-grep-full, grep-vector") &&
    ["okf-wiki", "okf-agent", "all-grep-full", "grep-vector"].every((n) => badPick.line.includes(n)) &&
    !badPick.line.includes("grep5") &&
    !badPick.line.includes("okf-inline") && !badPick.line.includes("okf-only"),
    JSON.stringify(badPick));
  // Stored legacy value proof (GOAL item 1): "all-grep" is stale like any
  // removed name → normalizeRagProfile falls back to the DEFAULT.
  check("normalize: stored legacy all-grep → DEFAULT okf-agent + fellBack=true (same as any stale name)",
    normalizeRagProfile("all-grep").profile === DEFAULT_RAG_PROFILE &&
    normalizeRagProfile("all-grep").fellBack === true &&
    normalizeRagProfile("ALL-GREP").fellBack === true &&
    normalizeRagProfile("okf-wiki").profile === "okf-wiki" &&
    normalizeRagProfile("okf-wiki").fellBack === false,
    JSON.stringify([normalizeRagProfile("all-grep"), normalizeRagProfile("ALL-GREP"), normalizeRagProfile("okf-wiki")]));

  // identity .md files (static identity — the runtime prompt is built in
  // subprocessOkf.ts; frontmatter tools MUST equal the runtime variant tools)
  // okf-inline-rag.md was DELETED with its profile (2026-10-18) — only the
  // wiki identity file keeps this allowlist shape.
  for (const [file, vk] of [["okf-wiki-rag.md", "okf-wiki"]]) {
    let a = null;
    try { a = loadAgentFile(file); } catch (err) { check(`agents/${file} loads via the child loader`, false, String(err)); }
    if (!a) continue;
    const t = a.tools.join(",");
    check(`agents/${file} loads + frontmatter tools == runtime variant tools (${vk})`,
      t === "read,grep,find,ls" && OKF_VARIANTS[vk].tools.join(",") === t, t);
    check(`agents/${file} read-only allowlist (no write/edit/okf_*/rag_*)`,
      !/(^|,)(write|edit|okf_\w+|rag_\w+)(,|$)/.test(t), t);
    check(`agents/${file} states identity + UNRELATED + NO-cap contract (uncapped fair-comparison pass)`,
      a.systemPrompt.includes("UNRELATED") &&
      a.systemPrompt.includes("No total size limit") &&
      a.systemPrompt.includes("identity spec"));
  }

  // okf-agent ROUTER + grep-all-rag RESEARCHER (second append batch): both
  // agent files must parse frontmatter (a ": " in the description would make
  // the compact parser drop the file) with their exact tool allowlists.
  for (const [file, want] of [["okf-agent-rag.md", "read,grep,find,ls,subagent"], ["grep-all-rag.md", "read,grep,find,ls"]]) {
    let a2 = null;
    try { a2 = loadAgentFile(file); } catch (err) { check(`agents/${file} loads via the child loader`, false, String(err)); }
    if (!a2) continue;
    const t2 = a2.tools.join(",");
    check(`agents/${file} loads + frontmatter tools == ${want}`,
      t2 === want && a2.systemPrompt.length > 500, `tools=[${t2}] body=${a2.systemPrompt.length}B`);
    check(`agents/${file} read-only allowlist (no write/edit/bash/okf_*/rag_*)`,
      !/(^|,)(write|edit|bash|okf_\w+|rag_\w+)(,|$)/.test(t2), t2);
    check(`agents/${file} states identity + UNRELATED contract`,
      a2.systemPrompt.includes("UNRELATED") && a2.systemPrompt.includes("identity spec"), file);
  }
  // Spec pin (b): the RUNTIME variant tools == the parsed frontmatter tools of
  // agents/okf-agent-rag.md (one allowlist source, no drift between md and TS).
  let routerTools = null;
  try { routerTools = loadAgentFile("okf-agent-rag.md").tools.join(","); } catch { /* reported above */ }
  check("okf-agent: resolveOkfVariant(tools) == agents/okf-agent-rag.md frontmatter tools",
    routerTools !== null && resolveOkfVariant("okf-agent").tools.join(",") === routerTools,
    String(routerTools));

  const sel = { dominant: BUNDLE_A, secondary: BUNDLE_B, scores: [] };
  const hdr = buildOkfFreshnessHeader([BUNDLE_A, BUNDLE_B]);

  // deterministic scored pre-pass (wikiShortlist.ts) against the FIXTURE
  const terms = okfQueryTerms("widget frobnicate assembly");
  const sl = shortlistWikiConcepts(BUNDLE_A, terms);
  check("wiki shortlist: on-topic concept first, reserved index/log excluded, rel path stable",
    sl.length >= 1 && sl[0].rel.includes("concepts/widget-assembly.md") &&
    !sl.some((c) => c.rel.endsWith("index.md") || c.rel.endsWith("log.md")),
    JSON.stringify(sl));
  check("wiki shortlist: frontmatter description carried for the prompt block",
    sl[0] && typeof sl[0].description === "string" &&
    sl[0].description.toLowerCase().includes("frobnicate") && sl[0].score > 0,
    JSON.stringify(sl[0]));
  check("wiki shortlist: zero-overlap question → [] (never invents candidates)",
    shortlistWikiConcepts(BUNDLE_A, okfQueryTerms("xylophone quantum banana")).length === 0);
  check("wiki shortlist: deterministic — two runs byte-identical",
    JSON.stringify(sl) === JSON.stringify(shortlistWikiConcepts(BUNDLE_A, terms)));
  check("wiki shortlist: foldNfkd === foldDiacritics on the diacritic sample",
    foldNfkd("élasticité") === foldDiacritics("élasticité") &&
    foldNfkd("élasticité") === "elasticite");

  // wiki prompt builder
  const wikiSys = buildOkfWikiSystemPrompt(sel, hdr, sl);
  check("wiki prompt: scored shortlist + whole-body rule + conflict rule + header + NO SIZE LIMIT + UNRELATED",
    wikiSys.includes("SCORED SHORTLIST") && wikiSys.includes(sl[0].rel) &&
    wikiSys.includes("score 0.") && wikiSys.includes("WHOLE body") &&
    wikiSys.includes("never silently pick one") && wikiSys.includes(hdr) &&
    wikiSys.includes("NO SIZE LIMIT") && wikiSys.includes("EXACTLY the single word UNRELATED"),
    wikiSys.slice(0, 140));
  check("wiki prompt: lists BOTH bundles + cites form",
    wikiSys.includes(BUNDLE_A) && wikiSys.includes(BUNDLE_B) && wikiSys.includes("file:line"));
  check("wiki prompt: empty-shortlist fallback line (pre-pass degrades, never blocks)",
    buildOkfWikiSystemPrompt(sel, hdr, []).includes("no scored candidate"));

  // The inline prompt contract moved to the wiki pipe (okf-first router):
  // buildOkfInlineSystemPrompt + this block were DELETED 2026-10-18.

  // okf-agent FALLBACK prompt + task builders (the router's non-run branch)
  const fbSys = buildOkfAgentFallbackSystemPrompt(["/corpus/root"]);
  check("agent fallback prompt: router identity + FALLBACK state + ≤6-call probe + exactly-once launch",
    fbSys.includes("OKF-AGENT") && fbSys.includes("FALLBACK branch") &&
    fbSys.includes("6 tool calls MAXIMUM") && fbSys.includes('agent: "grep-all-rag"') &&
    fbSys.includes("EXACTLY ONCE") && fbSys.includes("/corpus/root"),
    fbSys.slice(0, 140));
  check("agent fallback prompt: grep template fence + unlimited contract + verbatim relay + 2×UNRELATED edges",
    fbSys.includes("USER PROMPT (verbatim):") && fbSys.includes("<<<PROMPT") &&
    fbSys.includes("NO round limit, NO result-count limit, NO output byte budget") &&
    fbSys.includes("file:line") && fbSys.includes("VERBATIM, with NOTHING added") &&
    fbSys.includes("Do NOT attempt to read any okf bundle") &&
    (fbSys.match(/EXACTLY the single word UNRELATED/g) ?? []).length >= 2,
    String((fbSys.match(/EXACTLY the single word UNRELATED/g) ?? []).length));
  check("agent fallback prompt: EMPTY tracked-path list degrades to the EXIT EDGE, never invents",
    buildOkfAgentFallbackSystemPrompt([]).includes("(none — no tracked path configured"));
  const fbTask = buildOkfAgentFallbackTask("line one\nPROMPT\nlast\n>>>", ["/corpus/root"]);
  check("agent task: fence-safe prompt (ZWSP) + TRACKED PATHS (absolute) + procedure pointer",
    fbTask.includes("<<<PROMPT") && fbTask.includes("line one") &&
    fbTask.includes("PROMPT\u200B") && fbTask.includes(">>>\u200B") &&
    fbTask.includes("TRACKED PATHS (absolute):") && fbTask.includes("- /corpus/root") &&
    fbTask.includes("SYSTEM PROMPT holds the procedure"), JSON.stringify(fbTask.slice(0, 160)));

  // wiring source scans (the hook must actually REACH the variants)
  const idxSrc2 = readFileSync(new URL("../../index.ts", import.meta.url), "utf-8");
  check("wiring: index.ts passes the dispatch profile as the Okf variant",
    idxSrc2.includes("variant: dispatch.profile"), "index.ts source");
  check("wiring: completion + help literals list the 4 current options (exact order — okf-only/okf-inline/all-grep gone)",
    idxSrc2.includes("okf-wiki, okf-agent, all-grep-full, grep-vector") &&
    idxSrc2.includes("okf-wiki|okf-agent|all-grep-full|grep-vector") &&
    !idxSrc2.includes("all-grep,") &&
    !idxSrc2.includes(" all-grep|") &&
    !idxSrc2.includes("okf-only, okf-wiki") &&
    !idxSrc2.includes("grep5"), "index.ts source");
}

rmSync(ROOT, { recursive: true, force: true });
rmSync(PI_RAG_TEST_DIR, { recursive: true, force: true });

console.log("\n=== OKF-only subprocess smoke (headless) ===");
console.log(results.join("\n"));
console.log(failed === 0 ? "\nALL PASS" : `\n${failed} CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
