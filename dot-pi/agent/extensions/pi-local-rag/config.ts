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
  // HTML mirror pre-step (mirror.ts) — the NETWORK sibling of the PDF→TXT
  // pre-step: every EXPLICIT DB-modifying build entry point revalidates/fetches
  // mirrorSources into mirrorDumpFolder BEFORE its file walk (the age-triggered
  // background refresh passes mirror:false — oldness of the database must
  // never drive a fetch). A page file is updated only when the SERVER reports
  // the original changed (conditional GET: 304 = untouched, 200 = write iff
  // the content hash differs); there is NO age/refetch-window criterion. OFF
  // (completely silent) when both mirrorSources and mirrorDumpFolder are empty;
  // the dump folder is auto-appended to trackedPaths on the first fetch, so the
  // walk, the grep child corpus and all refreshes consume it like any local folder.
  mirrorSources: string[];     // seed URLs to crawl (http/https)
  mirrorDumpFolder: string;    // absolute folder receiving the raw HTML dumps
  mirrorDepth: number;         // same-host link-follow depth: 0 = seeds only
  mirrorMaxPages: number;      // hard page cap per pre-step run
  mirrorDelayMs: number;       // politeness delay between network requests (validations included)
  mirrorRevalidatePerRun: number; // explicit-run revalidation budget: 0 = EVERY
                                  // known page, N = round-robin ≤N/run
                                  // (least-recently-validated first)
  // Opt IN to the BLOCKING subprocess dispatch from the before_agent_start
  // hook. Default false = the hook injects NOTHING (only stale-index
  // detection runs — there is no inline auto-injection path, the hook never
  // spawns a child on its own). true enables the subprocess spawn (blocks the
  // turn), hard-capped by ragSubagentHookTimeoutMs (timeout/failure → the
  // hook injects nothing and never blocks the session).
  ragSubagentHookBlocking: boolean;
  ragSubagentHookTimeoutMs: number;
  // Injection process selection. The before_agent_start hook dispatches to
  // the configured process; every arm shares the SAME injection contract
  // (<rag-context>, display:false, run.ok success gate, empty → nothing, hard
  // overall timeout). Process names: "all-grep-full" (the production
  // corpus researcher) and "smoke" (the validation child).
  // normalizeRagSubprocess validates the stored value against these names:
  // absent → "all-grep-full", any other value → "all-grep-full" + one note.
  // The Okf profiles ("okf-wiki" / "okf-agent") WIN over this value (see
  // effectiveSubprocess below).
  ragSubprocess: InjectionProcess;
  // all-grep-full child reasoning level for the NEXT run — written by `/rag effort
  // [level]`, read at the all-grep-full call site (index.ts) and passed as spawn argv
  // `--thinking <level>`. Full pi enum: off, minimal, low, medium, high,
  // xhigh, max (`pi --help`); VALIDATION is per-model via
  // getSupportedThinkingLevels (unsupported model ⇒ ["off"], pi clamps).
  // Default "high" (GREP_THINKING_LEVEL in subprocessGrep.ts).
  ragThinkingLevel: string;
  // Persistent all-grep-full child MODEL assignment (`/rag model [assignment]`, empty =
  // none). Re-validated against `ctx.modelRegistry.getAvailable()` on EVERY
  // run: an unavailable stored value falls back to the session model (stderr
  // line — never spawns an unknown model). Precedence: opts.model > ragModel
  // (if valid) > ctx.model > GREP_MODEL — see resolveGrepModel in subprocessGrep.ts.
  ragModel: string;
  // Persistent subagent dispatch PROFILE (`/rag subagent [name]`). One of
  // RAG_PROFILES names; invalid stored values fall back to the DEFAULT (okf-agent) + one
  // warn line (normalizeRagProfile). Dispatch contract:
  // "okf-wiki" / "okf-agent" WIN over ragSubprocess → the Okf child (subprocessOkf.ts) —
  // see effectiveSubprocess below; every other profile keeps the ragSubprocess
  // dispatch unchanged in index.ts.
  ragProfile: string;
  // okf-creation toggle (`/rag okf creation [on|off]`, default ON). When true
  // an all-grep-full run hands its payload to the NON-BLOCKING detached writer child
  // (okfCreation.ts startDetachedOkfCreation) that enriches the OKF bundle(s)
  // under the tracked paths with genuinely-new findings. The hook reads it as
  // `ragOkfCreation !== false`, so an ABSENT key (legacy config) = enabled
  // (loadConfig's stale-key whitelist already fills it from defaultConfig).
  // Never blocks, never injects — the writer is fire-and-forget.
  ragOkfCreation: boolean;
}

/** The two injection processes a config can store (the Okf family is selected
 *  by ragProfile, never by this key). */
export type InjectionProcess = "all-grep-full" | "smoke";

/**
 * The persistent `/rag subagent` dispatch profiles = the PICKER LIST of
 * injection options. `name` is what is stored in ragProfile (case-insensitive
 * on input); `label` is the display text for the interactive picker.
 * Metric bracket at the end of every label = the ab2 uncapped blind-judge
 * bench (10 q): `NN% · time · tokens` — completeness · expected time · mean
 * tokens. Refresh: node tests/ab2/score-methods.mjs --report
 *
 * APPEND-ONLY: new injection options are PUSHED to the end of this array and —
 * if they are Okf-family variants — listed in OKF_VARIANT_PROFILES below.
 * Rows are never removed or renamed, so stored ragProfile values, the picker's
 * current-first ordering, the TAB completion and every test pin keep working;
 * adding a better option is a one-row append + one registry entry.
 *
 * `okf-agent` ("Okf agent - router: wiki first + grep fallback [78%/99% ·
 * 1.7m/4.1m · 65k/120k]" — ALL metrics per BRANCH: plan matched = okf-wiki
 * pipe (78% · 1.7m · 65k), fallback = all-grep family (99% · 4.1m · 120k)):
 * it is the ROUTER variant: when the deterministic okf plan matched it runs
 * the okf-wiki TF-IDF pipe itself, otherwise it quick-probes the tracked
 * resources and relays ONE grep-all-rag subagent answer (subprocessOkf.ts).
 */
export interface RagProfile { name: string; label: string }
export const RAG_PROFILES: RagProfile[] = [
  // Okf-family variants of the strict bundle child, dispatched to the SAME
  // Okf arm with a per-variant prompt/tools/cap (subprocessOkf.ts
  // OKF_VARIANTS registry).
  { name: "okf-wiki",  label: "Okf wiki - bundle TF-IDF pipe [78% · 1.7m · 65k]" },
  // The ROUTER variant: wiki first when the okf plan matched, quick probe +
  // grep-all-rag fallback otherwise (subprocessOkf.ts
  // OKF_VARIANTS["okf-agent"]).
  { name: "okf-agent", label: "Okf agent - router: wiki first + grep fallback [78%/99% · 1.7m/4.1m · 65k/120k]" },
  // The REFERENCE subprocess: the corpus researcher with NO payload cap and a
  // completeness-first annex (subprocessGrep.ts). Doubles as the benchmark
  // ceiling row (completeness -> 1).
  { name: "all-grep-full", label: "All greps full - no cap, completeness first [99% · 4.1m · 120k]" },
];
// DEFAULT = the okf-agent ROUTER (wiki first + grep fallback), proven by
// tests/smoke/run-okf-agent-live.mjs (fallback→nested relay, UNRELATED void and
// matched-branch scenarios all PASS). Invalid stored values + fresh configs
// land HERE (normalizeRagProfile / defaultConfig).
export const DEFAULT_RAG_PROFILE = "okf-agent";

/**
 * Profiles the Okf-family child OWNS (effective dispatch "Okf" — the strict
 * bundle child of subprocessOkf.ts with a per-profile variant). Membership is
 * THE dispatch test in effectiveSubprocess / resolveProfileChoice: a profile
 * outside this set dispatches to the stored ragSubprocess process instead of
 * the Okf child (and vice versa), so every Okf-family row of RAG_PROFILES must
 * appear here.
 */
export const OKF_VARIANT_PROFILES: ReadonlySet<string> = new Set([
  "okf-wiki", "okf-agent",
]);

export function defaultConfig(): RagConfig {
  return {
    ragEnabled: true, ragTopK: 5, ragScoreThreshold: 0.1, ragAlpha: 0.4,
    extraExtensions: [], excludeExtensions: [],
    trackedPaths: [], excludePatterns: [],
    mirrorSources: [], mirrorDumpFolder: "",
    mirrorDepth: 1, mirrorMaxPages: 50, mirrorDelayMs: 300,
    mirrorRevalidatePerRun: 0,  // 0 = revalidate every known page on each explicit run
    ragSubagentHookBlocking: false, ragSubagentHookTimeoutMs: 120_000,
    ragSubprocess: "all-grep-full",
    ragThinkingLevel: "high", //  /rag effort → GREP_THINKING_LEVEL default (subprocessGrep.ts)
    ragModel: "",                    // no persistent assignment — /rag model [assignment]
    ragProfile: DEFAULT_RAG_PROFILE, // okf-wiki | okf-agent | all-grep-full — /rag subagent [name]
    ragOkfCreation: true,            // detached okf-creation after all-grep-full runs — /rag okf creation [on|off] (default ON)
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
      // Truthfulness: the profile NOW drives dispatch — any Okf-family member
      // switches the child (the profile selects the variant), the others keep
      // ragSubprocess.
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
 * Pure profile → process mapping — THE dispatch contract: any profile in
 * OKF_VARIANT_PROFILES ("okf-wiki", "okf-agent") WINS over the ragSubprocess
 * config and spawns the Okf-family child ("Okf",
 * subprocessOkf.ts — the profile name selects the per-variant
 * prompt/tools/cap); the only other profile (all-grep-full)
 * dispatches to the stored ragSubprocess process (default
 * "all-grep-full"). The ragSubprocess argument runs through the SAME
 * validation the hook dispatches on (normalizeRagSubprocess), so a raw stored
 * value never leaks. An unknown stored profile never reaches this function:
 * normalizeRagProfile maps it to DEFAULT_RAG_PROFILE with fellBack=true.
 * Exported so tests/smoke/run-okf-subprocess.mjs pins this mapping directly,
 * NOT by executing the hook; /rag status renders the SAME function, so the
 * widget can never claim a different process than the hook will spawn.
 */
export function effectiveSubprocess(profile: string, ragSubprocess: string): string {
  return OKF_VARIANT_PROFILES.has(profile) ? "Okf" : normalizeRagSubprocess(ragSubprocess).sub;
}

/**
 * Read-time validation of the STORED ragSubprocess (machine rule: an invalid
 * stored value never reaches behavior silently). The dispatch understands
 * the process NAMES: "all-grep-full" (production researcher) and "smoke"
 * (validation child). Absent/null → "all-grep-full" quietly (a fresh config
 * is normal); any other non-empty value → "all-grep-full" with
 * `fellBack: true`, so the caller prints exactly ONE note. String() coercion:
 * a hand-edited number-typed value must NEVER throw in the reader.
 */
export function normalizeRagSubprocess(raw: unknown): { sub: InjectionProcess; fellBack: boolean; stored?: string } {
  const stored = String(raw ?? "").trim();
  if (!stored) return { sub: "all-grep-full", fellBack: false };
  const lower = stored.toLowerCase();
  if (lower === "all-grep-full" || lower === "smoke") {
    return { sub: lower, fellBack: false };
  }
  return { sub: "all-grep-full", fellBack: true, stored };
}

/**
 * ONE shared profile → effective-process reader: the before_agent_start
 * hook dispatch and the `/rag status` row must derive the process from the
 * SAME composition — normalizeRagProfile + the pure effectiveSubprocess
 * mapping + the normalizeRagSubprocess validation (a stored value outside the
 * process names — or NULL — resolves to "all-grep-full"), never to `null` —
 * otherwise a hand-edited `"ragSubprocess": null` shows status `null` while
 * the hook would spawn "all-grep-full". BOTH sites call this; nothing else
 * re-derives the value.
 */
export function effectiveFrom(
  config: Pick<RagConfig, "ragProfile" | "ragSubprocess">,
): { profile: string; fellBack: boolean; effective: string; sub: InjectionProcess; subFellBack: boolean; subStored?: string } {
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
 * row — the status site's use of the shared effectiveFrom() reader (ONE
 * source with the hook) plus the two truthfulness markers:
 *   - profile override: ` (ragSubprocess=X overridden by profile)` iff the
 *     PROFILE changed the value (compared against the validated
 *     normalizeRagSubprocess value — the same read the hook dispatches on,
 *     so a hand-edited null/stale value never claims a bogus override); the
 *     fragment prints the validated process name;
 *   - ` (hook inactive)` whenever ragSubagentHookBlocking !== true — the whole
 *     dispatch block sits behind that gate, so NO process value would run and
 *     the widget must not print one as active.
 * Pure string composition → run-rag-commands.mjs asserts the composed tag.
 */
export function buildSubprocessStatusTag(
  config: Pick<RagConfig, "ragProfile" | "ragSubprocess" | "ragSubagentHookBlocking">,
): string {
  const { effective, sub } = effectiveFrom(config);
  // Compare the effective name against the validated stored process name.
  const overridden = effective !== sub
    ? ` (ragSubprocess=${sub} overridden by profile)`
    : "";
  const inactive = config.ragSubagentHookBlocking !== true ? " (hook inactive)" : "";
  return `subprocess=${effective}${overridden}${inactive}`;
}

/**
 * The `/rag status` "okf-creation" row (feature: detached OKF-bundle
 * enrichment after all-grep-full runs) — ONE row, placed directly under the
 * Subagent profile row. Boolean → on|off; anything that is not exactly
 * `false` (including an ABSENT key) renders `on`, matching the hook read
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
    // Strip a UTF-8 BOM if present — JSON.parse throws on it.
    const parsed = JSON.parse(readFileSync(cfgFile, "utf-8").replace(/^\uFEFF/, ""));
    // Stale-key whitelist: the config schema is exactly RagConfig's key set
    // — keys outside it (stale pipeline keys, any unknown junk) are silently
    // ignored instead of surviving the spread. A stored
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
  // The live config.json may carry a UTF-8 BOM: loadConfig() strips it before
  // JSON.parse, saveConfig() re-emits it if present (none is added when the
  // file has none) so the file header stays stable across rewrites.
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
