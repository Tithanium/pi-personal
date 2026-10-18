/**
 * wikiShortlist.ts — deterministic wiki-style SCORED candidate shortlist for
 * the `okf-wiki` injection variant (APPENDED option 2026-10-17 — the okf-only
 * funnel in subprocessOkf.ts is untouched).
 *
 * Mechanism ported from the pi-okf-wiki source study
 * (C:/Users/connessn/.pi/scratch/wiki-src-brief.md): TF-IDF cosine scoring
 * over title/description/tags/body of a bundle's concept files, the scored
 * stage of the funnel `index.md map -> scored top-10 shortlist -> targeted
 * grep gaps -> 1-hop link expansion`. Faithful-and-bounded port:
 *   - idf(t) = log((1 + N) / (1 + df)) + 1            (wiki retrieval.ts:107)
 *   - d_w(t) = (1 + log(tf)) * idf                     (sublinear tf)
 *   - q_w(t) = idf for every query term
 *   - score  = cos(q, d) computed in the QUERY-TERM SUBSPACE only — the doc
 *     norm uses just the query-term components. Deliberate: the full-vocab
 *     norm would need every term's idf (O(vocab x N)) for a ranking only ever
 *     compared within ONE question; the subspace norm keeps scoring linear in
 *     (terms x docs) and fully deterministic with the same ordering power on
 *     a small bundle (N <= a few hundred docs).
 *   - zero-overlap docs score 0 and are EXCLUDED from the returned shortlist
 *     (wiki retrieval.ts:86 semantics).
 *
 * PURE + deterministic + read-only: no LLM, no network, fixed ordering
 * (score DESC, rel ASC). Reserved files (`index.md`, `log.md` — OKF §8) are
 * never loaded as concepts. Total by construction: a missing/unreadable file
 * is skipped, never thrown.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/** Shortlist width — fixed funnel width (wiki-src query.ts RETRIEVAL_LIMIT=10). */
export const WIKI_SHORTLIST_LIMIT = 10;

/** Per-file read cap: concept files above this are read truncated (frontmatter
 *  always sits at the top, so the scored head + description survive). */
export const WIKI_CONCEPT_FILE_CAP = 64 * 1024;

/** One concept file: absolute `path`, the READ text (capped) + the raw
 *  frontmatter `description:` line when present (rendered in the prompt). */
export interface WikiConceptDoc {
  path: string;
  text: string;
  description?: string;
}

/** One scored shortlist entry — `rel` is bundle-relative (the cite form the
 *  child uses, e.g. `concepts/nonlinear-problem.md`). */
export interface WikiScoredConcept {
  rel: string;
  score: number;
  description?: string;
}

/**
 * Diacritic fold — the SAME NFKD + strip-combining-marks as foldDiacritics in
 * subprocessOkf.ts, kept LOCAL on purpose: importing it would create an ESM
 * import cycle (subprocessOkf -> wikiShortlist) for two one-liners. Covered
 * by a parity check in tests/smoke/run-okf-subprocess.mjs.
 */
export function foldNfkd(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "");
}

/** TRUE for an OKF reserved file name (index.md / log.md — never concepts). */
export function isReservedBundleFile(path: string): boolean {
  const base = path.replace(/\\/g, "/").split("/").pop() ?? "";
  return base === "index.md" || base === "log.md";
}

/**
 * Recursive, order-stable `.md` walk of one bundle (entries sorted by path so
 * two runs over the same tree ALWAYS score identically — never trust readdir
 * order). Reserved files are excluded; non-`.md` files are excluded (the
 * bundle may hold attachments/data); reads are capped at capBytes.
 */
export function listBundleConceptFiles(bundleDir: string, capBytes = WIKI_CONCEPT_FILE_CAP): WikiConceptDoc[] {
  const out: WikiConceptDoc[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // unreadable dir — skip, never throw (discovery is total)
    }
    entries.sort((a, b) => a.localeCompare(b));
    for (const entry of entries) {
      const full = join(dir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.toLowerCase().endsWith(".md")) continue;
      if (isReservedBundleFile(full)) continue;
      try {
        const buf = readFileSync(full);
        const text = buf.subarray(0, Math.min(buf.length, capBytes)).toString("utf-8").replace(/\uFFFD+$/, "");
        out.push({ path: full, text, description: extractFrontmatterDescription(text) });
      } catch {
        // unreadable file — skip (a broken file must never sink the funnel)
      }
    }
  };
  walk(bundleDir);
  return out;
}

/**
 * First frontmatter `description:` value, raw and short (quotes/brackets
 * stripped, length-clamped). Extracted LINE-WISE (no YAML parser): the value
 * is rendered into a prompt line, never parsed, so a malformed block degrades
 * to "description absent" instead of failing the stage.
 */
export function extractFrontmatterDescription(text: string): string | undefined {
  if (!text.startsWith("---")) return undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 1; i < lines.length && i < 64; i++) {
    const line = lines[i];
    if (line.trim() === "---") break;
    const m = /^description:\s*(.+)$/.exec(line);
    if (m) {
      const v = m[1].trim().replace(/^["']|["']$/g, "").replace(/^\[|\]$/g, "");
      return v.length > 200 ? v.slice(0, 197) + "..." : v;
    }
  }
  return undefined;
}

/** Distinct lowercase, folded query tokens (>= 1 char — the CALLER decides
 *  term policy; okfQueryTerms already applies stopwords/length there). */
export function wikiTokens(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const w of foldNfkd(text.toLowerCase()).split(/[^a-z0-9]+/)) {
    if (!w) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return counts;
}

/** Normalize an absolute path to the bundle-relative cite form (both slashes). */
export function relLabel(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * TF-IDF cosine scores of every term across every doc (raw scores, unsorted,
 * zero-overlap docs included — the caller filters/sorts so tests can pin both
 * halves). Shared vocabulary statistics are computed ONCE here (df over all
 * docs), which is exactly what makes the idf weights stable within a question.
 */
export function scoreWikiDocs(terms: readonly string[], docs: readonly WikiConceptDoc[]): WikiScoredConcept[] {
  const tokenMaps: Map<string, number>[] = [];
  const N = docs.length;
  if (!N || !terms.length) return [];
  const df = new Map<string, number>();
  const termSet = new Set(terms);
  for (const d of docs) {
    const tokens = wikiTokens(d.text);
    tokenMaps.push(tokens);
    let seen = false;
    for (const t of termSet) {
      if ((tokens.get(t) ?? 0) > 0) {
        seen = true;
        break;
      }
    }
    if (seen) for (const t of termSet) if ((tokens.get(t) ?? 0) > 0) df.set(t, (df.get(t) ?? 0) + 1);
  }
  if (!df.size) return docs.map((d) => ({ rel: relLabel(d.path), score: 0, description: d.description }));
  const idf = new Map<string, number>();
  for (const [t, n] of df) idf.set(t, Math.log((1 + N) / (1 + n)) + 1);
  // Query norm: every query term contributes idf^2 — computed once, shared.
  let qNorm2 = 0;
  for (const t of termSet) qNorm2 += (idf.get(t) ?? 0) ** 2;
  const qNorm = Math.sqrt(qNorm2) || 1;
  return docs.map((d, i) => {
    const tokens = tokenMaps[i];
    let dot = 0;
    let dNorm2 = 0;
    for (const t of termSet) {
      const tf = tokens.get(t) ?? 0;
      if (!tf) continue;
      const w = (1 + Math.log(tf)) * (idf.get(t) ?? 0);
      dot += (idf.get(t) ?? 0) * w;
      dNorm2 += w * w;
    }
    const score = dNorm2 > 0 ? dot / (qNorm * Math.sqrt(dNorm2)) : 0;
    return { rel: relLabel(d.path), score, description: d.description };
  });
}

/**
 * The pre-pass entry point used by runSubprocessOkfOnly for the okf-wiki
 * variant: load the bundle's concept files, score them against the question
 * terms, drop zero-overlap docs and keep the top `limit` (score DESC, rel ASC
 * — deterministic tie-break, same rule as rankOkfBundles).
 */
export function shortlistWikiConcepts(
  bundleDir: string,
  terms: readonly string[],
  limit = WIKI_SHORTLIST_LIMIT,
): WikiScoredConcept[] {
  try {
    const docs = listBundleConceptFiles(bundleDir);
    return scoreWikiDocs(terms, docs)
      .filter((c) => c.score > 0)
      // BUNDLE-RELATIVE cite form (`concepts/foo.md`) — the child cites
      // bundle-relative, never absolute, paths (okf-only payload contract).
      .map((c) => ({ ...c, rel: relLabel(relative(bundleDir, c.rel)) }))
      .sort((a, b) => (b.score - a.score) || a.rel.localeCompare(b.rel))
      .slice(0, limit);
  } catch {
    return []; // the scored stage degrades to "no shortlist" — never blocks
  }
}