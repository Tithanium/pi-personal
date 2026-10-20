/**
 * subprocessOkf.ts — the Okf-family child: the OKF-BASED agent (profile
 * `okf-wiki`) and the OKF-THEN-ALL-GREP router (profile `okf-agent`).
 *
 * The Okf-family profiles — `okf-wiki` (scored wiki funnel) and `okf-agent`
 * (the ROUTER: the wiki funnel FIRST on a matched plan, the grep-all-rag
 * probe + relay as its second option) — both dispatched here by
 * effectiveSubprocess in config.ts (OKF_VARIANT_PROFILES). Unlike G (which
 * researches the indexed corpus), these children draw ONLY from the OKF
 * knowledge bundles — the
 * `okf/` directories under config.trackedPaths. The bundles are EXCLUDED from
 * the vector index by design (`excludePatterns: ["okf/*"]`, enforced at index
 * time in chunking.ts), so no rag_* tool can ever serve them: raw
 * read/grep/find/ls on the bundle files is the ONLY route (research/
 * okf-process-analysis.md §3).
 *
 * Division of labor (research §4 "Discovery + selection funnel"):
 *   PARENT (this module, deterministic, NO LLM):
 *     1. discoverOkfBundles(config.trackedPaths) — D1: dir entries only,
 *        missing/non-dir entries skipped without throwing;
 *     2. score every bundle's index.md against the question (D2: BM25-style
 *        length-normalized keyword counts over index.md — deterministic,
 *        no LLM; see scoreBundleIndexDocs);
 *     3. pick the dominant bundle (+ secondary only within OKF_SECONDARY_MARGIN);
 *     4. build the freshness header (D4: bundle path + index.md/log.md
 *        last-modified dates via fs.stat) and hand BOTH to the child prompt;
 *   CHILD (reads everything else): index.md map → frontmatter shortlist →
 *   targeted grep → curated synthesis with file:line cites.
 *
 * Edges (D3, STRICT — no fallthrough to G or any other resource):
 *   - NO bundle under trackedPaths / dominant affinity < OKF_MIN_AFFINITY
 *     → degraded { ok: false } result, nothing spawned, nothing injected;
 *   - the child answering exactly "UNRELATED" → isOkfUnrelated void predicate
 *     (shared runner shows ✓ + outcome "void", the hook injects nothing —
 *     the `if (sub === "S" || sub === "G" || okfOnly)` kill-switch in index.ts
 *     then returns before the legacy inline path).
 *
 * Runtime shape mirrors runSubprocessGrep: shared visible runner
 * (subprocessSmoke.ts → panel + escape gate), resolveGrepModel model precedence,
 * config thinking level, payload = the child's FINAL MESSAGE (≤ 10 KB,
 * freshness header as its first line), timeout = config.ragSubagentHookTimeoutMs.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RagQueryAgent } from "./spawnRagSubagent.ts";
import type { SubagentFrameData } from "./subagentFrame.ts";
import { runVisibleSubagent, type SmokeRunResult } from "./subprocessSmoke.ts";
import { GREP_THINKING_LEVEL, GREP_UNRELATED, resolveGrepModel } from "./subprocessGrep.ts";
import { shortlistWikiConcepts, type WikiScoredConcept } from "./wikiShortlist.ts";
import { ragEcho, type RagTerminalCtx } from "./ragTerminal.ts";
import { loadConfig } from "./config.ts";
import { startDetachedOkfCreation } from "./okfCreation.ts";

/** Raw, read-only tool allowlist for the Okf child ONLY:
 *  the deterministic funnel (index.md → frontmatter → targeted grep) never
 *  needs `bash`, and a mutating capability held behind prose-only prohibition
 *  is the wrong default for a strict read-only child. G keeps its own
 *  GREP_TOOLS (`…, bash`) unchanged. ONE source shared by
 *  agents/okf-wiki-rag.md frontmatter, the runtime `--tools` argv
 *  (spawnRagSubagent: agent.tools → args) and the tests. */
export const OKF_TOOLS: string[] = ["read", "grep", "find", "ls"];

/** Router allowlist for the `okf-agent` variant ONLY — deliberately a
 *  SEPARATE array (never the OKF_TOOLS reference): the probe still runs on
 *  raw read/grep/find/ls, but the fallback branch needs the pi-local-rag
 *  extension's `subagent` tool to launch the grep-all-rag researcher
 *  (agents/grep-all-rag.md frontmatter mirrors this list). Extensions
 *  auto-load in `-p` children, so `subagent` resolves when allowlisted. */
export const OKF_AGENT_TOOLS: string[] = ["read", "grep", "find", "ls", "subagent"];

/** Payload budget for the child's final message (research §4: G allows 15 KB,
 *  ≤ 10 KB recommended here for merge headroom under the <rag-context> wrapper). */
export const OKF_PAYLOAD_MAX_BYTES = 10 * 1024;

/** The exact final message meaning "off-bundle question → inject nothing".
 *  Shared with G — the SAME void contract (`UNRELATED[.!]*`). */
export const OKF_UNRELATED = GREP_UNRELATED;

/** D3 void predicate wired into the shared runner. */
export function isOkfUnrelated(text: string): boolean {
  return OKF_UNRELATED.test(text.trim());
}

// ─── injected options (APPEND-ONLY, 2026-10-17) — the variant registry ─────
//
// The `/rag subagent` picker is append-only: after the 2026-10-18
// consolidation the surviving Okf-family profiles are "okf-wiki" and
// "okf-agent" (the okf-only / okf-inline rows are gone) — Okf-FAMILY VARIANTS
// (config.ts OKF_VARIANT_PROFILES → effective "Okf" → this module). One
// registry row drives every per-variant difference: tools, payload cap and
// panel label; the system prompt is selected inside runSubprocessOkfOnly so
// the shared plan (planOkfRun) / freshness header / void edge / timeout /
// model precedence stay IDENTICAL across the family.

export type OkfVariantProfile = "okf-wiki" | "okf-agent";
export interface OkfVariantSpec {
  profile: OkfVariantProfile;
  /** Visible subagent-frame label (okf-wiki → "rag-okf-wiki", okf-agent →
   *  "rag-okf-agent" — in-service frames and tests see it). */
  label: string;
  /** Runtime `--tools` argv source (= the agent .md frontmatter tools). */
  tools: string[];
  /** Payload cap: capOkfPayload budget for the child's final message.
   *  0 = UNCAPPED — the cap call is skipped and the content flows verbatim
   *  (okf-agent's relayed grep-all-rag answer). */
  payloadMaxBytes: number;
}

export const OKF_VARIANTS: Record<OkfVariantProfile, OkfVariantSpec> = {
  // Fair-comparison pass 2026-10-18: EVERY row payloadMaxBytes = 0 (UNCAPPED) —
  // a per-method cap biases the cross-method benchmark (user decision). The
  // cap machinery stays for any future need; 0 skips the call (guard below).
  // wiki: scored TF-IDF pre-pass + trust/conflict funnel.
  "okf-wiki": { profile: "okf-wiki", label: "rag-okf-wiki", tools: OKF_TOOLS, payloadMaxBytes: 0 },
  // okf-agent: the ROUTER variant — on a matched planOkfRun it renders the
  // SAME wiki funnel ("okf-wiki as FIRST option", user 2026-10-18); on any
  // other plan kind it spawns the fallback probe + relay child
  // (buildOkfAgentFallbackSystemPrompt); payloadMaxBytes 0 = UNCAPPED (the
  // relayed grep-all-rag payload flows verbatim).
  "okf-agent": { profile: "okf-agent", label: "rag-okf-agent", tools: OKF_AGENT_TOOLS, payloadMaxBytes: 0 },
};

/** Resolve a stored/dynamic profile name to its variant spec. Unknown names
 *  degrade to okf-wiki (never throw — a hand-edited ragProfile reaches here
 *  only through normalizeRagProfile's membership check, this is the belt to
 *  that suspenders). */
export function resolveOkfVariant(profile: string | undefined): OkfVariantSpec {
  const key = String(profile ?? "").trim() as OkfVariantProfile;
  return OKF_VARIANTS[key] ?? OKF_VARIANTS["okf-wiki"];
}

// ─── payload budget enforcement ──────────────────────────────────────────────

/** The truncation marker for a given cap — the default (10 KB) value is
 *  byte-identical to the pre-variant OKF_TRUNCATION_MARKER (tests + payloads
 *  depend on that exact string). */
export function okfTruncationMarker(maxBytes: number): string {
  const kb = Math.round(maxBytes / 1024);
  return `\n…[truncated to ${kb} KB — full answer available on request]`;
}

/** The truncation marker appended when the child's final message exceeds
 *  okfTruncationMarker's default (OKF_PAYLOAD_MAX_BYTES = 10 KB). */
export const OKF_TRUNCATION_MARKER = okfTruncationMarker(OKF_PAYLOAD_MAX_BYTES);

export interface OkfPayloadCap {
  content: string;
  truncated: boolean;
  note?: string;
}

/**
 * Enforce OKF_PAYLOAD_MAX_BYTES on a child's final message (pure, unit-tested
 * both sides): at or under the cap → returned UNTOUCHED; over the cap →
 * truncate at a UTF-8-safe boundary (a cut multi-byte char decodes as
 * U+FFFD and is dropped so the re-encode never exceeds the budget), append
 * the marker and return a note for the runner/hook log. The returned content
 * is guaranteed ≤ maxBytes bytes.
 */
export function capOkfPayload(content: string, maxBytes: number = OKF_PAYLOAD_MAX_BYTES): OkfPayloadCap {
  const buf = Buffer.from(content, "utf-8");
  if (buf.length <= maxBytes) return { content, truncated: false };
  const marker = okfTruncationMarker(maxBytes);
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf-8"));
  const head = buf.subarray(0, budget).toString("utf-8").replace(/\uFFFD+$/, "");
  return {
    content: head + marker,
    truncated: true,
    note: `okf payload over cap — ${buf.length} B > ${maxBytes} B — truncated to ${Math.round(maxBytes / 1024)} KB`,
  };
}

// ─── D1 — bundle discovery (pure, deterministic, never throws) ────────────────

/**
 * Discover OKF bundles given config.trackedPaths. SCOPE (user decision D1):
 * a bundle is `<entry>/okf` for every trackedPaths entry that IS a directory —
 * file entries, missing paths and okf-less directories are skipped silently
 * (the live config carries a since-deleted temp FILE entry; statSync inside a
 * try/catch keeps discovery total). Skills bundles and the MWE playground are
 * deliberately OUT of scope: config-following only.
 */
export function discoverOkfBundles(trackedPaths: readonly string[]): string[] {
  const found: string[] = [];
  for (const entry of trackedPaths) {
    try {
      if (!statSync(entry).isDirectory()) continue; // file entry (D1: skipped)
      const bundle = join(entry, "okf");
      if (!statSync(bundle).isDirectory()) continue; // no okf/ child
      found.push(bundle);
    } catch {
      // missing/unreadable entry — skip, never throw (discovery is total)
    }
  }
  // Dedupe on the NORMALIZED absolute path, case-folded:
  // on Windows the same bundle can arrive as case/relative variants of one
  // path — raw-string dedupe would let it enter the ranking (and score) twice.
  const seen = new Map<string, string>();
  for (const p of found) {
    const key = resolve(p).toLowerCase();
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()];
}

// ─── D2 — dominant-bundle affinity (deterministic keyword overlap) ┍───────────

/**
 * Question stopwords — generic words that fire in BOTH indexes and carry no
 * bundle discrimination. Words shorter than 3 chars are filtered regardless
 * (they cannot discriminate either). Deliberately small: everything else is
 * evidence (including corpus names such as "fedoo"/"ansys").
 */
export const OKF_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "with", "this", "that", "these", "those", "from",
  "are", "was", "were", "been", "being", "what", "when", "where", "which",
  "while", "whose", "how", "why", "does", "did", "doing", "have", "has",
  "had", "you", "your", "can", "could", "cannot", "not", "any", "all",
  "its", "into", "than", "then", "them", "they", "their", "there", "here",
  "also", "just", "only", "much", "many", "more", "most", "some", "such",
  "very", "will", "would", "should", "shall", "may", "might", "must",
  "about", "after", "before", "between", "under", "over", "through",
  "during", "without", "within", "get", "got", "make", "made", "need",
  "needs", "want", "wants", "use", "uses", "using", "used", "give", "given",
  "please", "tell", "show", "example", "examples",
]);

/** Diacritic fold: NFKD-normalize then strip combining
 *  marks, so `élasticité` → `elasticite` instead of the mangled `lasticit`
 *  the raw /[^a-z0-9]+/ split produced. Applied to BOTH sides of the affinity
 *  scoring (question terms and index tokens). */
export function foldDiacritics(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "");
}

/** Distinct discriminating terms of a question (lowercased, diacritics
 *  folded, ≥ 3 chars, stopword-free, deduped — order follows first
 *  occurrence). */
export function okfQueryTerms(question: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const t of foldDiacritics(question.toLowerCase()).split(/[^a-z0-9]+/)) {
    if (t.length < 3 || OKF_STOPWORDS.has(t) || seen.has(t)) continue;
    seen.add(t);
    terms.push(t);
  }
  return terms;
}

/** One bundle's `index.md` as scored input. */
export interface OkfIndexDoc { path: string; text: string }

/**
 * Term hit counts of one question against one index.md — the scoring core:
 * one map term → occurrences, zero for terms the index never carries (so a
 * caller can sum every entry without filtering). A hub token W matches term T
 * iff `W === T` or (`T.length ≥ 5` && `W.startsWith(T)` — the light stem,
 * catching "problem(s)" but never a bare 3–4-char prefix like
 * "mesh" ⊄ "meshing"). Both question terms and index tokens are
 * diacritic-folded first (foldDiacritics), so
 * `élasticité` in an index answers an `elasticite` question term.
 */
export function countQuestionHits(question: string, indexText: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of okfQueryTerms(question)) counts.set(t, 0);
  if (!counts.size) return counts;
  for (const w of foldDiacritics(indexText.toLowerCase()).split(/[^a-z0-9]+/)) {
    if (!w) continue;
    for (const [t, c] of counts) {
      if (w === t || (t.length >= 5 && w.startsWith(t))) counts.set(t, c + 1);
    }
  }
  return counts;
}

/** BM25 length-normalization strength (the classic b). */
export const OKF_BM25_B = 0.75;

/**
 * D2 affinity — DETERMINISTIC keyword overlap of ONE question across the
 * discovered bundle indexes (pure, NO LLM):
 *   score(b) = Σ_t c_b(t) / (1 − b + b · |index.md_b| / mean|index.md|)
 * — the BM25 length normalization (b = OKF_BM25_B) applied to the RAW per-term
 * hit counts of countQuestionHits (hub token W matches term T iff
 * `W === T` or `T.length ≥ 5 && W.startsWith(T)`).
 *
 * Two deliberately UN-BM25 choices, both empirically calibrated on the real
 * bundle pair × the 12 suite questions (tests/ab2/questions.json — printed by
 * tests/smoke/run-okf-subprocess.mjs expectations):
 *   - NO tf saturation (k1 → ∞): saturating repeat counts flattens the
 *     dense-generic signature that lets an unrelated question (suite
 *     "unrelated_quantum") score as high as a real one (calibration: sat
 *     variants leave only a 1.06× gap; raw counts keep a ~2× gap);
 *   - NO cross-bundle idf: with 1–3 bundles df has no resolution (df ∈ {1,N})
 *     and it dilutes corpus-identity vocabulary (fedoo's index cross-references
 *     "ANSYS APDL", so idf wrongly splits the *apdl* signal), which flipped
 *     2 of 12 suite dominants.
 * The length term is what removes the big-index bias (fedoo index ≈ 8.4 KB vs
 * ANSYS ≈ 2 KB raw counts always favour fedoo). Scores are comparable ONLY
 * across bundles for the SAME question — the only thing callers do with them.
 */
export function scoreBundleIndexDocs(
  question: string,
  docs: readonly OkfIndexDoc[],
): OkfBundleScore[] {
  const perDoc = docs.map((d) => countQuestionHits(question, d.text));
  const n = docs.length;
  if (!n) return [];
  const avgLen = docs.reduce((s, d) => s + d.text.length, 0) / n;
  return docs.map((d, i) => {
    let hits = 0;
    for (const c of perDoc[i].values()) hits += c;
    const lenNorm = 1 - OKF_BM25_B + OKF_BM25_B * (d.text.length / (avgLen || 1));
    return { path: d.path, score: hits / lenNorm };
  });
}

/**
 * Minimum dominant-bundle affinity (in length-normalized keyword-hit units,
 * scoreBundleIndexDocs). Below it NOTHING is topically relevant → D3's
 * UNRELATED edge. Calibrated on the real bundle pair × the 12 suite questions
 * (tests/ab2/questions.json; asserted by tests/smoke/run-okf-subprocess.mjs,
 * which PRINTS the per-question scores): in-topic dominant scores run ≥ 12.36
 * (suite min, fedoo_stresseq_nlgeom) while the two "unrelated" suite
 * questions reach ≤ 6.18 (max TOTAL across both bundles) — 10 sits between
 * with ≥ 18 % headroom on the low side and ≥ 38 % on the high side; a RE-RUN
 * with the diacritic fold kept both bounds (min 12.36 /
 * max 6.18, identical to one decimal), so the floor stays 10. It also
 * holds for a single-bundle config (N=1 scores = raw hits: unrelated ≤ 9,
 * in-topic ≥ 18).
 */
export const OKF_MIN_AFFINITY = 10;

/**
 * D2 margin: the secondary bundle contributes only when its score is within
 * OKF_SECONDARY_MARGIN × the dominant's score — a documented, deterministic
 * gate; below it the bundle is topically distant and dropped. On the current
 * suite × corpus pair the runner-up ratio tops out at 0.64
 * (ansys_large_deflection), so no question earns a secondary today at 0.7 —
 * the rule fires only for genuinely even matchups (the margin is pinned both
 * sides by tests/smoke/run-okf-subprocess.mjs).
 */
export const OKF_SECONDARY_MARGIN = 0.7;

export interface OkfBundleScore {
  path: string;
  score: number;
  /** Why the score is 0 despite a readable bundle (e.g. oversized index.md).
   *  Surfaced in planOkfRun's degraded note. */
  note?: string;
}

/** Max bytes of a bundle index.md read on the hook's event loop:
 *  unbounded readFileSync before the panel exists is a stall
 *  risk — above this cap the bundle scores 0 (the same degradation as a
 *  missing index: it can never win the dominant slot), with an explanatory
 *  note on the score. 16 KB ≈ 2× the biggest real index (fedoo ≈ 8.4 KB). */
export const OKF_INDEX_SCAN_CAP = 16 * 1024;
export interface OkfSelection {
  dominant: string;
  secondary?: string;
  /** Every bundle score, sorted by score DESC, then path ASC (deterministic
   *  tie-break — paths are stable, no hash/ordering surprises). */
  scores: OkfBundleScore[];
}

/**
 * D2 selector (pure, given the ranking): dominant = best score (ties →
 * lexicographically smallest path — rankOkfBundles pre-sorts), secondary =
 * the best REMAINING bundle only when
 * `score ≥ OKF_MIN_AFFINITY && score ≥ OKF_SECONDARY_MARGIN × dominant`.
 * Returns undefined when NO bundle reaches OKF_MIN_AFFINITY (→ UNRELATED).
 */
export function selectOkfBundlesFromScores(
  scores: readonly OkfBundleScore[],
): OkfSelection | undefined {
  if (!scores.length) return undefined;
  const dominant = scores[0];
  if (dominant.score < OKF_MIN_AFFINITY) return undefined;
  const secondary = scores.slice(1).find(
    (s) => s.score >= OKF_MIN_AFFINITY && s.score >= OKF_SECONDARY_MARGIN * dominant.score,
  );
  return { dominant: dominant.path, secondary: secondary?.path, scores: [...scores] };
}

/** fs ranking: read every bundle's `index.md` (a missing/unreadable map
 *  scores 0 — a bundle without its map can never win the dominant slot,
 *  which correctly degrades toward the UNRELATED edge; an index.md above
 *  OKF_INDEX_SCAN_CAP is likewise NOT read — scored 0 with a note),
 *  then the mini-BM25 above; sorted score DESC, path ASC
 *  (deterministic tie-break). */
export function rankOkfBundles(
  bundles: readonly string[],
  question: string,
): OkfBundleScore[] {
  const notes = new Map<string, string>();
  const docs = bundles.map((path) => {
    let text = "";
    try {
      const indexFile = join(path, "index.md");
      if (statSync(indexFile).size > OKF_INDEX_SCAN_CAP) {
        // Oversized map — never scan it unbounded on the hook event loop.
        notes.set(
          path,
          `index.md exceeds the ${OKF_INDEX_SCAN_CAP} B scan cap — not read, scored 0`,
        );
        return { path, text };
      }
      text = readFileSync(indexFile, "utf-8");
    } catch {
      // no map — leave empty, score 0 (never throws)
    }
    return { path, text };
  });
  return scoreBundleIndexDocs(question, docs)
    .map((s) => (notes.has(s.path) ? { ...s, note: notes.get(s.path) } : s))
    .sort((a, b) => (b.score - a.score) || a.path.localeCompare(b.path));
}

/** rankOkfBundles + selectOkfBundlesFromScores in one call. */
export function selectOkfBundles(
  bundles: readonly string[],
  question: string,
): OkfSelection | undefined {
  return selectOkfBundlesFromScores(rankOkfBundles(bundles, question));
}

// ─── D3 — the run plan (what the parent decides BEFORE spawning) ──────────────

export type OkfPlan =
  | { kind: "no-bundles"; note: string }
  | { kind: "unrelated"; note: string }
  | { kind: "run" } & OkfSelection;

/**
 * Pure plan: discovery + affinity in one deterministic step. `kind:
 * "run"` = spawn the child with this selection; the other two kinds are the
 * D3 edges — the caller returns a degraded { ok: false } result WITHOUT
 * spawning (nothing to read, nothing to inject; no fallthrough to G or the
 * legacy inline path).
 */
export function planOkfRun(trackedPaths: readonly string[], question: string): OkfPlan {
  const bundles = discoverOkfBundles(trackedPaths);
  if (!bundles.length) {
    return {
      kind: "no-bundles",
      note: "no okf bundle under the tracked paths — nothing to inject (OKF-only edge)",
    };
  }
  const scores = rankOkfBundles(bundles, question);
  const selection = selectOkfBundlesFromScores(scores);
  if (!selection) {
    return {
      kind: "unrelated",
      note: `nothing topically relevant in the okf bundles (affinity < ${OKF_MIN_AFFINITY}: ${scores.map((s) => `${s.path} ${s.score.toFixed(2)}${s.note ? ` [${s.note}]` : ""}`).join(", ")}) — nothing to inject (UNRELATED edge)`,
    };
  }
  return { kind: "run", ...selection };
}

// ─── D4 — freshness header (payload line 1) ───────────────────────────────────

function bundleStamp(filePath: string, ctx?: RagTerminalCtx): string {
  try {
    return statSync(filePath).mtime.toISOString().slice(0, 10);
  } catch (err) {
    // Degrade to "unknown", but never INVISIBLY: ONE
    // report through the mode-gated channel (stderr in print, warning toast
    // in the TUI), never a throw (a missing log.md is a normal absence — the
    // note disambiguates it from a permission/stat failure on index.md).
    ragEcho(
      ctx,
      `[rag] okf freshness stamp unavailable — ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      "warning",
    );
    return "unknown";
  }
}

/**
 * D4 payload header — ONE line: every selected bundle's path plus the
 * last-modified dates of its `index.md` and `log.md` (fs.stat), so the parent
 * model can weigh staleness without opening the bundle. The child is told to
 * start its final message with EXACTLY this line.
 */
export function buildOkfFreshnessHeader(bundles: readonly string[], ctx?: RagTerminalCtx): string {
  const parts = bundles.map(
    (b) => `${b} (index.md ${bundleStamp(join(b, "index.md"), ctx)}, log.md ${bundleStamp(join(b, "log.md"), ctx)})`,
  );
  return `OKF bundles: ${parts.join(" | ")}`;
}

// ─── prompt builders (dynamic — bundle paths live in config, not in the agent md)

/** Production OKF task body (the user prompt, verbatim, plus deliverable terms).
 *  FENCE SAFETY lives in fenceOkfPrompt below (SHARED with
 *  buildOkfAgentFallbackTask — this builder's output stays byte-identical). */
const OKF_TASK_FENCES = ["<<<PROMPT", "PROMPT", ">>>"];

/** FENCE SAFETY — the SHARED fence-safe copy of a user
 *  prompt: a user-prompt line EQUAL to one of the heredoc tokens
 *  (`<<<PROMPT`, `PROMPT`, `>>>`) would otherwise terminate the fence early
 *  and let the trailing instruction read as user text — each such inner line
 *  gets a zero-width space (U+200B) appended: minimal, deterministic,
 *  visually verbatim (the real fences stay untouched). Parity with G is
 *  inherited; only the Okf path is fixed here. */
function fenceOkfPrompt(userPrompt: string): string {
  return userPrompt
    .split("\n")
    .map((line) => (OKF_TASK_FENCES.includes(line.trim()) ? line + "\u200B" : line))
    .join("\n");
}

export function buildOkfTask(userPrompt: string): string {
  const body = fenceOkfPrompt(userPrompt);
  return [
    `USER PROMPT (verbatim):`,
    `<<<PROMPT`,
    body,
    `PROMPT`,
    `>>>`,
    ``,
    `Begin the research now. FINAL MESSAGE = the context payload starting with the freshness header (or exactly UNRELATED).`,
  ].join("\n");
}

// ─── wiki funnel system prompt (okf-wiki — 2026-10-17, router-first for okf-agent too) ──

/** Shared bundle list block (DOMINANT + secondary lines) — rendered by the
 *  wiki prompt below, the profile-independent part of the envelope. */
function okfBundleBlock(selection: OkfSelection): string {
  const primary = `- ${selection.dominant}  (DOMINANT — start here)`;
  const secondary = selection.secondary
    ? `\n- ${selection.secondary}  (secondary — cross-check/extend only where it adds to the dominant)`
    : "\n- (no secondary bundle within the affinity margin)";
  return `${primary}${secondary}`;
}

/**
 * The `okf-wiki` system prompt — the APPENDED scored-funnel variant: the
 * parent runs a deterministic TF-IDF screen over the dominant bundle's concept
 * files (wikiShortlist.ts — ported from pi-okf-wiki, see
 * ~/.pi/scratch/wiki-src-brief.md) and the child works the four-stage wiki
 * funnel (map → scored candidates → grep gaps → 1-hop expansion) with the
 * trust/conflict/evidence rules. Same identity/edges/payload envelope in
 * BOTH Okf profiles' matched branch (okf-agent renders this same wiki pipe —
 * "okf-wiki as FIRST option"): freshness header line 1, `## <sub-ask>` sections
 * with file:line cites, UNRELATED = void, read-only, no own knowledge.
 */
export function buildOkfWikiSystemPrompt(
  selection: OkfSelection,
  header: string,
  shortlist: readonly WikiScoredConcept[],
): string {
  const shortlistBlock = shortlist.length
    ? shortlist
        .map((c, i) =>
          `${i + 1}. ${c.rel}  (score ${c.score.toFixed(3)})${c.description ? ` — ${c.description}` : ""}`,
        )
        .join("\n")
    : "- (no scored candidate — rely on the index.md map + targeted grep)";
  return `You are OKF-WIKI — the knowledge-bundle RESEARCHER subagent (wiki-style scored funnel) of a local-RAG setup. Your complete answer is INJECTED as context into a parent conversation that will use it to answer the user well. Your ONLY sources of truth are the OKF knowledge bundles below — reached with the raw read / grep / find / ls tools. NO rag_* retrieval tools, NO web, NO other corpus, NO answering from your own knowledge: outside the bundles the question is UNRELATED.

OKF BUNDLES (your ONLY sources of truth):
${okfBundleBlock(selection)}

SCORED SHORTLIST (deterministic parent pre-pass — TF-IDF over the dominant bundle's concept files, best candidates first)
${shortlistBlock}
Treat it as a CANDIDATES list, never as the answer: files absent from it can still serve sub-asks — the index.md map governs.

BUNDLE ANATOMY
- \`index.md\` — the concept map (bullet links + one-line synopses): read the DOMINANT bundle's FIRST. \`log.md\` — append-only history, possibly huge: headings only, NEVER inline or quote it at length. Concept/topic files — Markdown + YAML frontmatter (\`description:\`, often \`tags:\`, \`type:\`, \`status:\`, \`verified:\`).

METHOD (four stages — the reading is YOURS, the parent only ranked the candidates)
1. MAP — read the dominant bundle's index.md; locate the bullets serving each sub-ask (secondary bundle's index.md = cross-check only).
2. SCORED CANDIDATES — for each shortlisted file: OPEN it and read the WHOLE body (a snippet is never enough); extract the exact passages (signatures, parameter tables, steps, constraints).
3. GAPS — targeted grep + read for what map and shortlist did not cover.
4. EXPANSION — follow ONE hop of explicit concept links (supersedes / see-also / relative Markdown links) only where they add or resolve evidence.

EVIDENCE RULES (trust + conflicts)
- Prefer evidence the bundle marks \`verified:\` / newer; whatever declares itself stale, stub, unverified or self-inconsistent must be flagged INLINE where it affects the claim.
- When two sources disagree and neither is marked canonical/superseding: present BOTH and label them unverified — never silently pick one (write a \`## Conflicts\` section where they span sub-asks).
- Removed/archived/trash content is NEVER evidence: if a link points into it, note "source removed" and do not quote it.

PAYLOAD (= your FINAL MESSAGE), Markdown, NO SIZE LIMIT (fair-comparison pass — completeness beats brevity)
- LINE 1 must be EXACTLY this freshness header (the parent shows it for staleness):
${header}
- Then \`## <sub-ask>\` sections covering EVERY sub-ask; every fact carries a bundle-relative \`file:line\` cite (e.g. \`concepts/foo.md:12\`) AND quotes the decisive line verbatim.
- Wisdom over volume: synthesis serving the question, quoted precisely — no process report, no preamble.

RELEVANCE EDGE (STRICT)
- If the bundles contain NOTHING topically relevant to the question, your FINAL MESSAGE must be EXACTLY the single word UNRELATED — nothing else. There is NO fallback corpus; do not answer from your own knowledge.

RULES
- The bundles are READ-ONLY. Never write, edit or create files, never author/validate bundles (okf_capture and the okf_* tools are NOT yours), never run commands that modify anything.
- Ground everything in what you actually read; never invent a file:line or a bundle path.
- No query/round/tool budget, but once every sub-ask is served, stop. The payload IS your final message.`;
}

// ─── okf-agent router: the FALLBACK prompt + task (second batch) ────────────

/**
 * The `okf-agent` FALLBACK system prompt — the branch the HOST takes when
 * planOkfRun did NOT return "run" (no okf bundle under the tracked paths, or
 * every affinity below OKF_MIN_AFFINITY). Unlike every other Okf variant
 * this profile does NOT degrade the run: the child probes the tracked
 * resources ITSELF, launches the `grep-all-rag` corpus researcher
 * EXACTLY ONCE via the extension's `subagent` tool on the first genuine hit
 * and relays the subagent's full answer VERBATIM as the payload. No freshness
 * header (nothing matched), payload = variant.payloadMaxBytes 0 = UNCAPPED, and the shared
 * void edge still applies (a final message of exactly UNRELATED injects
 * nothing — see isOkfUnrelated).
 */
export function buildOkfAgentFallbackSystemPrompt(trackedPaths: readonly string[]): string {
  const paths = trackedPaths.length
    ? trackedPaths.map((p) => `- ${p}`).join("\n")
    : "- (none — no tracked path configured; nothing to probe → take the EXIT EDGE)";
  return `You are OKF-AGENT — the ROUTER subagent of pi-local-rag's \`okf-agent\` injection option (profile \`okf-agent\`). Your complete FINAL MESSAGE is injected as context into a parent conversation that will use it to answer the user well — it IS the payload, not a report about one.

STATE (the host already decided this — do NOT redo it)
- The host already ran the quick OKF-relevance check: this is the FALLBACK branch — NO okf bundle matched the topic (the tracked-path list below may be empty). Do NOT attempt to read any okf bundle, and do NOT answer from your own knowledge: your ONLY sources are the TRACKED RESOURCES below, reached with raw grep / find / ls / read.

TRACKED PATHS (absolute):
${paths}

STEP 1 — RESOURCE PROBE (you do it YOURSELF, quickly)
- With raw grep / find / ls / read against ONLY the tracked paths above, run a HANDFUL of query-term probes — about 6 tool calls MAXIMUM — to decide whether the tracked resources relate to the question even remotely. Probe \`index.md\` maps and \`description:\`-rich frontmatter files FIRST.
- Stop at the FIRST genuine hit (a file, heading, description or grep line that speaks to the question even sideways).

EXIT EDGE (nothing relates — take it the moment that is clear)
- If nothing in the resources relates to the question — or the tracked-path list above is empty — your FINAL MESSAGE must be EXACTLY the single word UNRELATED, and you stop (empty-payload edge; nothing gets injected).

STEP 2 — LAUNCH the corpus researcher (EXACTLY ONCE)
- On the first genuine hit, call the \`subagent\` tool EXACTLY ONCE with this task argument — the GREP TEMPLATE, with <USER PROMPT> filled from your own task body VERBATIM:
    { agent: "grep-all-rag", task: <the filled template below> }
    USER PROMPT (verbatim):
    <<<PROMPT
    <USER PROMPT>
    PROMPT
    >>>
    TRACKED PATHS (absolute):
${paths}
    Contract: UNLIMITED greps and reads — NO round limit, NO result-count limit, NO output byte budget; search EVERYTHING under the tracked paths; relevance-filtered VERBATIM quotes organized under \`## <aspect>\` sections, every quote carrying a \`file:line\` cite (path relative to the scanned root); exactly UNRELATED if nothing fits.
- Then WAIT for its answer. Never launch a second call, for any reason.

STEP 3 — RELAY (= your FINAL MESSAGE)
- Your FINAL MESSAGE is the subagent's FULL answer VERBATIM, with NOTHING added — no preamble, no freshness header, no process report (its answer already is a \`## …\` payload with \`file:line\` cites).
- If the subagent call FAILS or its answer is empty, your FINAL MESSAGE must be EXACTLY the single word UNRELATED — never invent content.

RULES (universal)
- The tracked files are READ-ONLY: never write, edit or create files, never run modifying commands.
- You have NO rag_* retrieval tools and NO okf_* authoring tools.
- Ground everything in what was actually read; never invent a \`file:line\` or a path.`;
}

/**
 * The `okf-agent` FALLBACK task body: the SAME fence-safe copy of the user
 * prompt as buildOkfTask (shared fenceOkfPrompt — ZWSP protection against
 * heredoc-token lookalike lines), the absolute tracked-path list, and a
 * one-line pointer that the whole procedure lives in the system prompt.
 */
export function buildOkfAgentFallbackTask(userPrompt: string, trackedPaths: readonly string[]): string {
  return [
    `USER PROMPT (verbatim):`,
    `<<<PROMPT`,
    fenceOkfPrompt(userPrompt),
    `PROMPT`,
    `>>>`,
    ``,
    `TRACKED PATHS (absolute):`,
    ...trackedPaths.map((p) => `- ${p}`),
    ``,
    `The SYSTEM PROMPT holds the procedure — follow it (probe → launch grep-all-rag ONCE → relay).`,
  ].join("\n");
}

// ─── the subprocess (mirror of runSubprocessGrep) ────────────────────────────────

export interface SubprocessOkfOptions {
  prompt: string;
  ctx: ExtensionContext;
  /** config.trackedPaths — the ONLY scope bundle discovery looks at (D1). */
  trackedPaths: string[];
  /** config.ragSubagentHookTimeoutMs — hard cap. */
  timeoutMs: number;
  model?: string;
  /** config.ragModel — re-validated each run by resolveGrepModel (shared with G). */
  ragModel?: string;
  /** config.ragThinkingLevel → child `--thinking <level>` (off…max). */
  thinkingLevel?: string;
  /** Classical-subagent result frame (see subagentFrame.ts). */
  appendFrame?: (frame: SubagentFrameData) => void;
  /** Injection option (the `/rag subagent` profile that dispatched here —
   *  config.ts OKF_VARIANT_PROFILES). Absent/unknown → "okf-wiki", the
   *  original strict variant. The hook passes
   *  `dispatch.profile` (already normalized). */
  variant?: string;
}

/**
 * Serve the OKF-only profile for one user prompt. Never throws: degrades to
 * { ok: false } + note (the hook then injects nothing and the conversation
 * proceeds — NO fallthrough to G or the legacy inline path, index.ts owns the
 * kill-switch). Pre-spawn decisions (discovery/affinity) are the pure helpers
 * above, so tests cover them without spawning anything. On a clean run the
 * payload budget is ENFORCED here (capOkfPayload): content
 * flows verbatim from runVisibleSubagent → buildRagInjectionText otherwise.
 */
export async function runSubprocessOkfOnly(opts: SubprocessOkfOptions): Promise<SmokeRunResult> {
  // Per-variant spec FIRST: the `okf-agent` ROUTER must reach its FALLBACK
  // branch below even when planOkfRun degraded — every other variant keeps
  // the strict pre-spawn edge byte-identical (degraded result, NO spawn).
  const variant = resolveOkfVariant(opts.variant);
  const plan = planOkfRun(opts.trackedPaths, opts.prompt);
  if (plan.kind !== "run" && variant.profile !== "okf-agent") {
    // D3 edge: no bundle / nothing relevant → degraded result, NO spawn.
    return {
      ok: false,
      escaped: false,
      content: null,
      wallMs: 0,
      tokensIn: 0,
      tokensOut: 0,
      note: plan.note,
    };
  }
  // Same model/thinking precedence as G (opts.model > ragModel if valid >
  // ctx.model > GREP_MODEL — one stderr line when a stored ragModel is skipped).
  const model = resolveGrepModel(opts);
  const thinkingLevel = opts.thinkingLevel ?? GREP_THINKING_LEVEL;
  // Per-variant system prompt; plan/header/void edge/timeout/model precedence
  // are SHARED across the Okf family (appended options 2026-10-17);
  // okf-agent is the router: matched plan → the WIKI funnel (okf-wiki as
  // FIRST option), any other plan kind → the fallback probe + grep-all-rag
  // relay (no freshness header).
  // `!` (definite assignment): the prompt-selection `if` below is exhaustive
  // over OkfVariantProfile ("okf-wiki" | "okf-agent") — no dead else that
  // could silently mask a registry/type drift.
  let systemPrompt!: string;
  let taskBody: string;
  if (plan.kind !== "run") {
    // `okf-agent` ONLY — the guard above took every other variant here:
    // FALLBACK router branch, child spawns with no header (nothing matched).
    systemPrompt = buildOkfAgentFallbackSystemPrompt(opts.trackedPaths);
    taskBody = buildOkfAgentFallbackTask(opts.prompt, opts.trackedPaths);
  } else {
    const header = buildOkfFreshnessHeader(
      plan.secondary ? [plan.dominant, plan.secondary] : [plan.dominant],
      opts.ctx,
    );
    taskBody = buildOkfTask(opts.prompt);
    if (variant.profile === "okf-wiki" || variant.profile === "okf-agent") {
      // okf-agent (the ROUTER): "okf-wiki as FIRST option" (user, 2026-10-18) —
      // matched plan -> deterministic TF-IDF shortlist + wiki funnel; the
      // grep-all-rag fallback (buildOkfAgentFallbackSystemPrompt) stays the
      // second option.
      const shortlist = shortlistWikiConcepts(plan.dominant, okfQueryTerms(opts.prompt));
      systemPrompt = buildOkfWikiSystemPrompt(plan, header, shortlist);
    }
  }
  const agent: RagQueryAgent = {
    systemPrompt,
    tools: variant.tools,
    model,
    thinkingLevel,
    filePath: "",
  };
  const run = await runVisibleSubagent({
    prompt: opts.prompt,
    ctx: opts.ctx,
    timeoutMs: opts.timeoutMs,
    // Same silent-stretch budget as G: a grep round over 80+ bundle files can
    // pause output longer than the 45 s default. EXCEPTION — okf-agent ONLY,
    // and ONLY on the FALLBACK router branch (`plan.kind !== "run"`): that
    // branch's task launches a NESTED subagent (grep-all-rag) whose call can
    // emit no child stdout for the whole nested run, so the family formula
    // would false-kill it — nested silence only exists there, so only there
    // the silence watchdog equals the hard cap. The MATCHED branch
    // (`plan.kind === "run"`, wiki funnel, nothing nested) and every
    // other variant keep the family formula byte-identical.
    stallMs: variant.profile === "okf-agent" && plan.kind !== "run"
      ? opts.timeoutMs
      : Math.min(120_000, Math.max(45_000, Math.floor(opts.timeoutMs / 4))),
    label: variant.label,
    agent,
    meta: `${model} · thinking ${thinkingLevel}`,
    taskBody,
    isVoidPayload: isOkfUnrelated,
    appendFrame: opts.appendFrame,
  });
  // ── NON-BLOCKING okf-creation enrichment — RELAY arm ONLY (fire-and-forget) ──
  // THIS is "the same process when only the grep-all-rag agent is used"
  // (user, 2026-10-19): the `okf-agent` FALLBACK branch (`plan.kind !==
  // "run"`) is the only Okf-family path whose payload is corpus research —
  // the nested grep-all-rag researcher's answer relayed verbatim — i.e. the
  // same class of genuinely-new findings the detached writer captures after a
  // G run in index.ts. The WIKI funnel branches (matched-plan okf-agent /
  // okf-wiki) never call it: their payload already lives in the bundles (and
  // "okf-wiki" stays out of OKF_CREATE_PROFILES as a second line of defense).
  // Contract mirrors the index.ts call exactly: SYNCHRONOUS, NEVER awaited
  // (zero await in this block — runVisibleSubagent above is the run itself),
  // NO ctx.ui, gated by config.ragOkfCreation before the call, one writer
  // child max (okfCreation.ts module latch); the writer child inherits env
  // PI_RAG_SUBAGENT=1 from spawnRagSubagent, so the before_agent_start hook is
  // never registered inside it — the writer can NEVER re-enter this path.
  // Failure degrades to ONE stderr line (ragEcho) — never a thrown error into
  // the injection hook. Void edge (gate miss: empty payload / < 800 B / < 5
  // cites / throttled) is silent (ragQuiet inside the gate).
  if (variant.profile === "okf-agent" && plan.kind !== "run" && run.ok && run.content) {
    const config = loadConfig();
    if (config.ragOkfCreation !== false) {
      try {
        startDetachedOkfCreation({
          prompt: opts.prompt,
          payload: run.content,
          trackedPaths: opts.trackedPaths,
          profile: variant.profile,
          ctx: opts.ctx,
          ok: run.ok,
        });
      } catch (err) {
        ragEcho(opts.ctx, `[rag] okf-creation dispatch failed (okf-agent relay): ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    }
  }
  if (run.content === null) return run;
  // Payload budget: under the variant's cap the content is returned
  // untouched; over it, truncate at a UTF-8-safe boundary, append the marker
  // and surface a note (merged with any existing one) so the hook's
  // "injected" line shows why the payload shrank. payloadMaxBytes 0 = the
  // variant is declared UNCAPPED (okf-agent) — the cap call is SKIPPED and
  // the content flows verbatim.
  if (variant.payloadMaxBytes <= 0) return run;
  const capped = capOkfPayload(run.content, variant.payloadMaxBytes);
  if (!capped.truncated) return run;
  return {
    ...run,
    content: capped.content,
    note: run.note ? `${run.note} · ${capped.note}` : capped.note,
  };
}