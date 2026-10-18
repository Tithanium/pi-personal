import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { configFile, getRagDir } from "./store.ts";
import { DEFAULT_TEXT_EXTS } from "./constants.ts";

export interface RagConfig {
  ragEnabled: boolean;
  ragTopK: number;
  ragScoreThreshold: number;
  ragAlpha: number; // 0 = pure vector, 1 = pure BM25
  extraExtensions: string[];   // user-added file extensions (e.g. [".cs", ".tex"])
  excludeExtensions: string[]; // extensions to drop from the default set
  trackedPaths: string[];      // absolute paths previously passed to /rag index
  excludePatterns: string[];   // gitignore-style path patterns
  // Opt IN to the BLOCKING subprocess dispatch from the before_agent_start
  // hook. Default false = the hook injects NOTHING (only stale-index
  // detection runs — the legacy inline auto-injection path was removed in
  // goal v3 PART 4 step 2). true enables the subprocess spawn (blocks the
  // turn), hard-capped by ragSubagentHookTimeoutMs (timeout/failure → the
  // hook injects nothing and never blocks the session).
  ragSubagentHookBlocking: boolean;
  ragSubagentHookTimeoutMs: number;
  // Injection subprocess selection. The before_agent_start hook dispatches to
  // the configured subprocess; every arm shares the SAME injection contract
  // (<rag-context>, display:false, run.ok success gate, empty → nothing, hard
  // overall timeout). Survivors of goal v3 PART 4 step 3: "G" (production —
  // the grep & expand process, formerly codenamed "D"), "S" (smoke);
  // "A"/"B"/"C"/"EF" were removed — normalizeRagSubprocess maps any stored
  // legacy value to "G": "A"/"B"/"C"/"EF" with one stderr note, the old
  // "D" code SILENTLY (pure rename, no behavior change — a stored
  // "ragSubprocess": "D" keeps working through the alias, never a removed
  // branch). The Okf profiles ("okf-wiki" / "okf-agent") WIN over this value (see
  // effectiveSubprocess below).
  ragSubprocess: "G" | "S";
  // grep & expand child reasoning level for the NEXT run — written by `/rag effort
  // [level]`, read at the grep & expand call site (index.ts) and passed as spawn argv
  // `--thinking <level>`. Full pi enum: off, minimal, low, medium, high,
  // xhigh, max (`pi --help`); VALIDATION is per-model via
  // getSupportedThinkingLevels (unsupported model ⇒ ["off"], pi clamps).
  // Default "high" preserves the previously hard-coded GREP_THINKING_LEVEL.
  ragThinkingLevel: string;
  // Persistent grep & expand child MODEL assignment (`/rag model [assignment]`, empty =
  // none). Re-validated against `ctx.modelRegistry.getAvailable()` on EVERY
  // run: an unavailable stored value falls back to the session model (stderr
  // line — never spawns an unknown model). Precedence: opts.model > ragModel
  // (if valid) > ctx.model > GREP_MODEL — see resolveGrepModel in subprocessGrep.ts.
  ragModel: string;
  // Persistent subagent dispatch PROFILE (`/rag subagent [name]`). One of
  // RAG_PROFILES names; invalid stored values fall back to the DEFAULT (okf-agent) + one
  // warn line (normalizeRagProfile). Dispatch (goal v3 PART 5, task 5):
  // "okf-wiki" / "okf-agent" WIN over ragSubprocess → the Okf child (subprocessOkf.ts) —
  // see effectiveSubprocess below; every other profile keeps the ragSubprocess
  // dispatch unchanged in index.ts.
  ragProfile: string;
  // okf-creation toggle (`/rag okf creation [on|off]`, default ON). When true
  // a G-arm run hands its payload to the NON-BLOCKING detached writer child
  // (okfCreation.ts startDetachedOkfCreation) that enriches the OKF bundle(s)
  // under the tracked paths with genuinely-new findings. The hook reads it as
  // `ragOkfCreation !== false`, so an ABSENT key (legacy config) = enabled
  // (loadConfig's stale-key whitelist already fills it from defaultConfig).
  // Never blocks, never injects — the writer is fire-and-forget.
  ragOkfCreation: boolean;
}

/**
 * The persistent `/rag subagent` dispatch profiles = the PICKER LIST of
 * injection options. `name` is what is stored in ragProfile (case-insensitive
 * on input); `label` is the display text for the interactive picker.
 * Metric bracket at the end of every label = the ab2 uncapped blind-judge
 * bench (10 q, 2026-10-18): `NN% · time · tokens` — completeness · expected
 * time · mean tokens. Refresh: node tests/ab2/score-methods.mjs --report
 *
 * APPEND-ONLY (user decision 2026-10-17 — nothing deleted, options added;
 * ONE exception: PICKER CLEANUP 2026-10-18 removed the original `all-grep`
 * row — its prompt branch survives in subprocessGrep.ts as the default for
 * unknown variants, and a STORED legacy "all-grep" falls back to okf-agent
 * through normalizeRagProfile (fellBack=true), like any stale name):
 * new injection options are PUSHED to the end of this array and — if they are
 * Okf-family variants — listed in OKF_VARIANT_PROFILES below. Existing rows
 * are never removed or renamed, so stored ragProfile values, the picker's
 * current-first ordering, the TAB completion and every test pin keep working;
 * adding a better option later is a one-row append + one registry entry.
 *
 * LATEST PUSH — `okf-agent` ("Okf agent - router: wiki first + grep fallback [78%/99% · 1.7m/4.1m · 65k/120k]"
 * — ALL metrics per BRANCH: plan matched = okf-wiki pipe (78% · 1.7m · 65k),
 * fallback = all-grep family (99% · 4.1m · 120k):
 * followed exactly that rule (one row at the end + one OKF_VARIANT_PROFILES
 * entry). It is the ROUTER variant: when the deterministic okf plan matched
 * it runs the okf-wiki TF-IDF pipe itself, otherwise it quick-probes the tracked
 * resources and relays ONE grep-all-rag subagent answer (subprocessOkf.ts).
 */
export interface RagProfile { name: string; label: string }
export const RAG_PROFILES: RagProfile[] = [
  // ── appended options (2026-10-17) — Okf-family variants of the strict
  // bundle child, dispatched to the SAME Okf arm below with a per-variant
  // prompt/tools/cap (subprocessOkf.ts OKF_VARIANTS registry). ──
  { name: "okf-wiki",  label: "Okf wiki - bundle TF-IDF pipe [78% · 1.7m · 65k]" },
  // ── appended option (second batch) — the ROUTER variant: wiki first
  // when the okf plan matched, quick probe + grep-all-rag fallback otherwise
  // (subprocessOkf.ts OKF_VARIANTS["okf-agent"]). APPEND-ONLY, like above. ──
  { name: "okf-agent", label: "Okf agent - router: wiki first + grep fallback [78%/99% · 1.7m/4.1m · 65k/120k]" },
  // -- appended option (third batch) -- the REFERENCE subprocess: the all-grep
  // researcher with the 15 KB payload cap LIFTED and a completeness-first annex
  // (subprocessGrep.ts variant; classic all-grep runs stay byte-identical).
  // Doubles as the benchmark ceiling row (completeness -> 1). APPEND-ONLY. --
  { name: "all-grep-full", label: "All greps full - no cap, completeness first [99% · 4.1m · 120k]" },
  // -- appended option (fourth batch) -- grep + rag VECTOR: the corpus
  // researcher additionally wielding rag_query/rag_expand (hybrid BM25+vector
  // search over C:\Users\connessn\.pi\rag) beside exact grep — subprocessGrep.ts
  // VECTOR_TOOLS + the VECTOR annex. APPEND-ONLY. --
  { name: "grep-vector", label: "Grep + rag vector - hybrid DB search [88% · 2.6m · 98k]" },
];
// DEFAULT = the okf-agent ROUTER (wiki first + grep fallback) — user
// decision at the end of the dev/validation cycle, proven by
// tests/smoke/run-okf-agent-live.mjs (fallback→nested relay, UNRELATED void and
// matched-branch scenarios all PASS). Invalid stored values + fresh configs
// land HERE (normalizeRagProfile / defaultConfig). Row order shows the
// surviving profiles only — consolidation 2026-10-18 (user decision):
// okf-only + okf-inline rows REMOVED (stored legacy values fall back here).
export const DEFAULT_RAG_PROFILE = "okf-agent";

/**
 * Profiles the Okf-family child OWNS (effective dispatch "Okf" — the strict
 * bundle child of subprocessOkf.ts with a per-profile variant). Membership
 * replaces the old `profile === "okf-only"` test inside effectiveSubprocess /
 * resolveProfileChoice. CONSOLIDATION 2026-10-18 (user decision): okf-only +
 * okf-inline rows were removed from RAG_PROFILES — above all, a row of RAG_PROFILES
 * missing here would silently fall through to the ragSubprocess dispatch
 * instead of the Okf child (and vice versa).
 */
export const OKF_VARIANT_PROFILES: ReadonlySet<string> = new Set([
  "okf-wiki", "okf-agent",
]);

export function defaultConfig(): RagConfig {
  return {
    ragEnabled: true, ragTopK: 5, ragScoreThreshold: 0.1, ragAlpha: 0.4,
    extraExtensions: [], excludeExtensions: [],
    trackedPaths: [], excludePatterns: [],
    ragSubagentHookBlocking: false, ragSubagentHookTimeoutMs: 120_000,
    ragSubprocess: "G",
    ragThinkingLevel: "high", // was the hard-coded GREP_THINKING_LEVEL — see /rag effort
    ragModel: "",                    // no persistent assignment — /rag model [assignment]
    ragProfile: DEFAULT_RAG_PROFILE, // okf-wiki | okf-agent | all-grep-full | grep-vector — /rag subagent [name] (legacy all-grep → okf-agent)
    ragOkfCreation: true,            // detached okf-creation after G runs — /rag okf creation [on|off] (default ON)
  };
}

/**
 * Result of the pure `/rag subagent [name]` reducer — the pick-list branch
 * (no arg) is shown by the handler as ctx.ui.select, never saved here; only
 * `set` names a profile the caller may persist, only `error` rejects input
 * (machine rule: no silent fallback on assignment).
 */
export type ProfileOutcome =
  | { kind: "show"; profile: string; line: string }
  | { kind: "set"; profile: string; line: string }
  | { kind: "error"; line: string };

/**
 * Pure `/rag subagent [name]` reducer: no arg → show the current profile +
 * the valid names; valid name (case-insensitive) → set (canonical casing);
 * anything else → error listing EVERY valid name. Mirrors resolveReasoning
 * (subprocessGrep.ts): every branch carries one printable line.
 */
export function resolveProfileChoice(input: string | undefined, current: string): ProfileOutcome {
  const raw = (input ?? "").trim();
  const valid = RAG_PROFILES.map((p) => p.name).join(", ");
  if (!raw) {
    return { kind: "show", profile: current, line: `subagent profile: ${current} (valid: ${valid})` };
  }
  const match = RAG_PROFILES.find((p) => p.name.toLowerCase() === raw.toLowerCase());
  if (match) {
    return {
      kind: "set",
      profile: match.name,
      // Truthfulness (goal v3 PART 5, task 5): the profile NOW drives
      // dispatch — any Okf-family member switches the child (the profile
      // selects the variant), the others keep ragSubprocess (2026-10-17:
      // membership test replaces `=== "okf-only"` for the appended rows).
      line: OKF_VARIANT_PROFILES.has(match.name)
        ? `subagent profile ${match.name} saved (ragProfile → persists; dispatch switches to the Okf child, variant ${match.name})`
        : `subagent profile ${match.name} saved (ragProfile → persists; dispatch unchanged — ragSubprocess continues)`,
    };
  }
  return { kind: "error", line: `invalid subagent profile "${raw}" — valid: ${valid} (case-insensitive)` };
}

/**
 * Read-time normalization of the STORED ragProfile (machine rule: an invalid
 * stored value never reaches behavior silently). Absent/empty key → the
 * default WITHOUT warning (a fresh config is normal); a NON-EMPTY unknown
 * value → automatic fallback to DEFAULT_RAG_PROFILE + `fellBack: true`, so
 * the caller prints exactly ONE warn line.
 */
export function normalizeRagProfile(raw: string | undefined): { profile: string; fellBack: boolean } {
  // String() coercion: the stored value comes from JSON — a hand-edited
  // "ragProfile": 5 (number) would throw a TypeError on .trim() and abort
  // the reader instead of falling back to the default.
  const stored = String(raw ?? "").trim();
  if (!stored) return { profile: DEFAULT_RAG_PROFILE, fellBack: false };
  const lower = stored.toLowerCase();
  if (RAG_PROFILES.some((p) => p.name === lower)) return { profile: lower, fellBack: false };
  return { profile: DEFAULT_RAG_PROFILE, fellBack: true };
}

/**
 * Pure profile → subprocess mapping — THE dispatch contract (goal v3 PART
 * 5, task 5, extended 2026-10-17): any profile in OKF_VARIANT_PROFILES
 * ("okf-only", "okf-wiki", "okf-inline", "okf-agent") WINS over the ragSubprocess config
 * and spawns the Okf-family child (display token "Okf", subprocessOkf.ts —
 * the profile name selects the per-variant prompt/tools/cap); every other
 * profile (all-grep-full, grep-vector) keeps whatever ragSubprocess holds untouched
 * (default "G" — the grep & expand researcher, the process formerly
 * codenamed "D"). The ragSubprocess argument runs through the SAME
 * read-time normalization the hook dispatches on (normalizeRagSubprocess:
 * A/B/C/EF and the old "D" all resolve to "G"), so a raw legacy value
 * never leaks — effectiveSubprocess("all-grep-full", "D"|"EF") returns "G".
 * A STORED legacy "all-grep" never reaches this function at all:
 * normalizeRagProfile falls back to DEFAULT (okf-agent) with fellBack=true,
 * the same as any stale name.
 * Exported so tests/smoke/run-okf-subprocess.mjs pins this mapping directly,
 * NOT by executing the hook; /rag status renders the SAME function, so the
 * widget can never claim a different subprocess than the hook will spawn.
 */
export function effectiveSubprocess(profile: string, ragSubprocess: string): string {
  return OKF_VARIANT_PROFILES.has(profile) ? "Okf" : normalizeRagSubprocess(ragSubprocess).sub;
}

/**
 * Read-time normalization of the STORED ragSubprocess (goal v3 PART 4 step 3,
 * back-compat; extended by the D → G RENAME round): the A/B/C/EF pipelines
 * were REMOVED from the dispatch. A stored legacy value in {A,B,C,EF} (any
 * case) resolves to "G" (the grep & expand researcher) with
 * `fellBack: true`, so the caller prints exactly ONE stderr note and dispatch
 * never reaches a removed branch. The old codename "D" is a SILENT alias of
 * "G": same result, `fellBack: false` — a pure rename with NO stderr note and
 * NO behavior change (the live ~/.pi/rag/config.json still storing
 * "ragSubprocess": "D" keeps working). "g"/"s" pass through unchanged; an
 * absent/null key quietly defaults to "G" (a fresh config is normal); any
 * other non-empty garbage also falls back with one note. String() coercion
 * (like normalizeRagProfile): a hand-edited number-typed value must NEVER
 * throw in the reader.
 */
const LEGACY_RAG_SUBPROCESS = new Set(["a", "b", "c", "ef"]);
export function normalizeRagSubprocess(raw: unknown): { sub: "G" | "S"; fellBack: boolean; stored?: string } {
  const stored = String(raw ?? "").trim();
  if (!stored) return { sub: "G", fellBack: false };
  const lower = stored.toLowerCase();
  // Canonical display casing: the status tag and every log line must print
  // "G"/"S", never the lowercased input. "d" = SILENT legacy alias of the
  // renamed process G (no note — pure rename).
  if (lower === "g" || lower === "d") return { sub: "G", fellBack: false };
  if (lower === "s") return { sub: "S", fellBack: false };
  if (LEGACY_RAG_SUBPROCESS.has(lower)) return { sub: "G", fellBack: true, stored };
  return { sub: "G", fellBack: true, stored };
}

/**
 * User-facing process NAME for a dispatch token — the /rag status tag and
 * the footer label print what the process IS: G renders "grep & expand",
 * Okf and S stay as they read (their tokens are already self-describing).
 * Pure; the token comparison in effectiveFrom keeps using the SHORT codes.
 */
export function subprocessDisplayName(token: string): string {
  return token === "G" ? "grep & expand" : token;
}

/**
 * ONE shared profile → effective-subprocess reader (critic finding 4): the
 * before_agent_start hook dispatch and the `/rag status` row must derive the
 * subprocess from the SAME composition — normalizeRagProfile + the pure
 * effectiveSubprocess mapping + the normalizeRagSubprocess read (a stored
 * legacy A/B/C/EF value — or NULL — resolves to "G" (the old "D" code is a
 * silent alias), never to `null` and never to a removed branch) — otherwise a
 * hand-edited `"ragSubprocess": null` shows status `null` while the hook
 * would spawn "G". BOTH sites call this; nothing else re-derives the value.
 */
export function effectiveFrom(
  config: Pick<RagConfig, "ragProfile" | "ragSubprocess">,
): { profile: string; fellBack: boolean; effective: string; sub: "G" | "S"; subFellBack: boolean; subStored?: string } {
  const norm = normalizeRagProfile(config.ragProfile);
  const sub = normalizeRagSubprocess(config.ragSubprocess);
  const effective = effectiveSubprocess(norm.profile, sub.sub);
  return {
    profile: norm.profile,
    fellBack: norm.fellBack,
    effective,
    sub: sub.sub,
    subFellBack: sub.fellBack,
    subStored: sub.stored,
  };
}

/**
 * The composed `subprocess=…` fragment of the `/rag status` "RAG injection:"
 * row — the status site's use of the shared effectiveFrom() reader (critic
 * finding 4: single source with the hook) plus the two truthfulness markers
 * (critic finding 1):
 *   - profile override: ` (ragSubprocess=X overridden by profile)` iff the
 *     PROFILE changed the value (compared against the normalized
 *     normalizeRagSubprocess value — the same read the hook dispatches on,
 *     so a hand-edited null/legacy value never claims a bogus override); the
 *     fragment prints the NORMALIZED short code ("G"/"S") — never the old
 *     "D" codename, never a raw legacy letter);
 *   - ` (hook inactive)` whenever ragSubagentHookBlocking !== true — the whole
 *     dispatch block sits behind that gate, so NO subprocess value would run
 *     and the widget must not print one as active.
 * The computed value renders the PROCESS NAME via subprocessDisplayName
 * (G → "grep & expand", Okf/S as-is) instead of a bare letter code.
 * Pure string composition → run-rag-commands.mjs asserts the composed tag.
 */
export function buildSubprocessStatusTag(
  config: Pick<RagConfig, "ragProfile" | "ragSubprocess" | "ragSubagentHookBlocking">,
): string {
  const { effective, sub } = effectiveFrom(config);
  // Compare the SHORT codes (both sides live in token space — effective is
  // "G"/"S"/"Okf" AFTER the D→G rename), then render the name.
  const overridden = effective !== sub
    ? ` (ragSubprocess=${sub} overridden by profile)`
    : "";
  const inactive = config.ragSubagentHookBlocking !== true ? " (hook inactive)" : "";
  return `subprocess=${subprocessDisplayName(effective)}${overridden}${inactive}`;
}

/**
 * The `/rag status` "okf-creation" row (feature: detached OKF-bundle
 * enrichment after G runs) — ONE row, placed directly under the Subagent
 * profile row. Boolean → on|off; anything that is not exactly `false`
 * (including an ABSENT legacy key) renders `on`, matching the hook read
 * `config.ragOkfCreation !== false`. Pure string composition.
 */
export function buildOkfCreationStatusRow(th: RagRowTheme, enabled: boolean): string {
  const label = (k: string) => th.fg("dim", k.padEnd(18));
  const val = (v: string, color: string) => th.fg(color, v);
  return "  " + label("okf-creation:") + (enabled ? val("on", "success") : val("off", "warning"));
}

/**
 * Pure `/rag okf creation [on|off]` reducer — mirrors resolveProfileChoice:
 * no arg → the status line (`show`, the handler then pops the ctx.ui.select
 * with the CURRENT value first); `on`/`off` (case-insensitive) → `set`
 * (line = the confirmation template the handler notifies verbatim);
 * anything else → `error` listing `on, off` (machine rule: no silent
 * fallback on assignment). The `on`/`off` state is passed in as `current`
 * ("on"/"off") so the reducer stays pure.
 */
export type OkfCreationOutcome =
  | { kind: "show"; on: boolean; line: string }
  | { kind: "set"; on: boolean; line: string }
  | { kind: "error"; line: string };

export function resolveOkfCreationChoice(input: string | undefined, current: string): OkfCreationOutcome {
  const raw = (input ?? "").trim().toLowerCase();
  const on = current !== "off";
  if (!raw) {
    return { kind: "show", on, line: `okf-creation (creation OKF after grep runs): ${on ? "on" : "off"} (valid: on, off)` };
  }
  if (raw !== "on" && raw !== "off") {
    return { kind: "error", line: `invalid okf-creation argument "${input}" — valid: on, off` };
  }
  return {
    kind: "set",
    on: raw === "on",
    line: `okf-creation (creation OKF after grep runs) -> "${raw}" — persists in ${configFile(getRagDir())}`,
  };
}

/**
 * Minimal theme surface the `/rag status` row builders need — tests pass a
 * pass-through stub (`{ fg: (_c, s) => s }`). Declared with METHOD syntax on
 * purpose: ctx.ui.theme's `fg(color: ThemeColor, text: string)` is then
 * structurally assignable (bivariant parameters).
 */
export interface RagRowTheme { fg(color: string, text: string): string; }

/**
 * The `/rag status` "Subagent profile" row, extracted verbatim from the
 * status widget composition so run-rag-commands.mjs asserts the COMPOSED row
 * (label + value + profile meta + fallback note) — wiring previously
 * untested. Pure string composition; no dispatch/handler behavior change.
 */
export function buildProfileStatusRow(
  th: RagRowTheme,
  profile: { profile: string; fellBack: boolean },
  stored: string,
  metaLabel: string | undefined,
): string {
  const label = (k: string) => th.fg("dim", k.padEnd(18));
  const val = (v: string | number) => th.fg("success", String(v));
  return "  " + label("Subagent profile:") + val(profile.profile) +
    th.fg("dim", `  (${metaLabel ?? "?"})${profile.fellBack ? `  stored "${stored}" invalid — fell back` : ""}`);
}

export function loadConfig(): RagConfig {
  const cfgFile = configFile(getRagDir());
  if (!existsSync(cfgFile)) return defaultConfig();
  try {
    // Strip a UTF-8 BOM if present (this machine's live config.json has one
    // — JSON.parse throws on it, and the old catch silently fell back to
    // defaults, ignoring every live value).
    const parsed = JSON.parse(readFileSync(cfgFile, "utf-8").replace(/^\uFEFF/, ""));
    // Stale-key whitelist (goal v3 PART 4 step 5): the schema was shrunk to
    // the G/S/Okf surface — keys of REMOVED pipelines (and any unknown junk)
    // are silently ignored instead of surviving the old spread. A stored
    // config that still carries stale keys loads fine and yields EXACTLY the
    // current default key set (known overrides applied, missing keys from
    // defaults); the live config file itself is never rewritten by a read.
    const defaults = defaultConfig() as unknown as Record<string, unknown>;
    const src: Record<string, unknown> =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    const picked: Record<string, unknown> = {};
    for (const key of Object.keys(defaults)) {
      if (key in src && src[key] !== undefined) picked[key] = src[key];
    }
    return { ...defaults, ...picked } as unknown as RagConfig;
  } catch { return defaultConfig(); }
}

export function saveConfig(config: RagConfig) {
  const cfgFile = configFile(getRagDir());
  // R5 lesson — the live config.json may carry a UTF-8 BOM. loadConfig() strips
  // it before JSON.parse, but saveConfig() must NOT destroy it on rewrite:
  // detect an existing BOM and re-emit it so the file header stays stable.
  // (If the file has no BOM, none is added — preserve exactly what was there.)
  let bom = "";
  if (existsSync(cfgFile) && readFileSync(cfgFile, "utf-8").startsWith("\uFEFF")) bom = "\uFEFF";
  writeFileSync(cfgFile, bom + JSON.stringify(config, null, 2));
}

/** Normalize a user-supplied extension to lowercase ".ext" form. */
export function normalizeExt(ext: string): string {
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

/** Build the effective extension allowlist from defaults + user config. */
export function resolveExtensions(config: Pick<RagConfig, "extraExtensions" | "excludeExtensions">): Set<string> {
  const set = new Set(DEFAULT_TEXT_EXTS);
  for (const e of config.extraExtensions) {
    const n = normalizeExt(e);
    if (n) set.add(n);
  }
  for (const e of config.excludeExtensions) {
    const n = normalizeExt(e);
    if (n) set.delete(n);
  }
  return set;
}
