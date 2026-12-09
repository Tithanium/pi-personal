/**
 * ALAN_connector — /ALAN_connector (fully self-contained TypeScript implementation)
 *
 * This extension is intentionally shipped as a single file:
 *   ~/.pi/agent/extensions/ALAN_connector/index.ts
 *
 * It ships as a single file. At runtime it creates two files next to index.ts:
 *   api_config.json         — local SECRET, persists the API key after first use
 *   alan_models_report.txt  — NON-secret: full model list + main properties
 *                             (context window, max output tokens, vision, capabilities…),
 *                             rewritten on every run. Never contains the API key.
 *
 * It does NOT use:
 *   - PowerShell scripts
 *   - external .ps1 / .cmd / .bat helpers
 *   - probe_result.json
 *   - external log files
 *
 * What it does:
 *   1. Calls GET {baseUrl}/models directly from Node.
 *   2. Builds the model list FROM SCRATCH on every run: no cache, no append. Duplicate ids are
 *      dropped (first occurrence wins), ids matching ALAN_EXCLUDE_MODELS are dropped, and the
 *      result REPLACES providers.alan.models entirely (see the list-update contract below).
 *   3. Refuses to write when the new list is SHORTER than the stored one, unless ALAN_ALLOW_SHRINK=1
 *      or the user confirms the shrink in the TUI: a truncated gateway answer can no longer
 *      silently remove models from models.json.
 *   4. Lets the user pick a model in a TUI picker that starts on the model currently wired for alan;
 *      in headless mode that same model is kept (the first one when nothing is wired yet).
 *   5. Writes providers.alan into ~/.pi/agent/models.json.
 *   6. Sets defaultProvider/defaultModel in ~/.pi/agent/settings.json.
 *   7. Creates timestamped .bak_yyyyMMdd_HHmmss backups before writing, unless the
 *      latest existing backup already has identical content (avoids redundant backups).
 *   8. Writes alan_models_report.txt AFTER a successful write, so the report is the trace of what
 *      actually reached models.json — a cancelled run leaves the previous report in place.
 *   9. Hot-applies the selected model to the running session when possible.
 *  10. Reuses the stored API key from api_config.json (or existing models.json) on later runs.
 *
 * List-update contract (mirrored one-for-one in /ALBERT_connector):
 *   - one probe = one fresh list; nothing is merged with a previous run;
 *   - duplicate ids are dropped, and every dropped id is named in the report;
 *   - providers.alan.models is deleted then reassigned, so a model retired upstream disappears here;
 *   - every other provider of models.json (notably "albert" and hand-written ones such as
 *     "alan-ragcap") is preserved untouched;
 *   - a shrink needs an explicit confirmation, or ALAN_ALLOW_SHRINK=1 in headless mode;
 *   - a probe that yields no usable model aborts before any write.
 */

import type { ExtensionAPI, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync, copyFileSync, unlinkSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────
/** Provider id written into models.json. Every other provider is preserved untouched. */
const PROVIDER_ID = "alan";
const SERVICE = "ALAN";
const COMMAND_NAME = "ALAN_connector";
const WIDGET_KEY = "ALAN_connector";
/** Comma-separated, case-insensitive id substrings to drop (e.g. "embed,bge,rerank"). Empty by default. */
const ENV_EXCLUDE_MODELS = "ALAN_EXCLUDE_MODELS";
/** Set to 1/true/yes to accept a shorter model list without an interactive confirmation. */
const ENV_ALLOW_SHRINK = "ALAN_ALLOW_SHRINK";

const DEFAULT_BASE_URL = "https://alan.univ-grenoble-alpes.fr/api";
const DEFAULT_CONTEXT_WINDOW = 32_768;
const DEFAULT_MAX_TOKENS = 32_768;
const FETCH_TIMEOUT_MS = 20_000;

/**
 * Ceiling applied to the `maxTokens` written into models.json.
 *
 * WHY the cap exists (verified 2026-12-08, DeepSeek-V4.1-Flash):
 * the gateway advertises `max_output_tokens` EQUAL to `max_input_tokens` for most entries
 * (1048576 / 1048576 here), which is a litellm routing-config artifact, not a real output limit.
 * pi sends `maxTokens` as the request's output budget, clamped to
 *   contextWindow - estimatedPromptTokens - 4096
 * (pi's CONTEXT_SAFETY_TOKENS, `clampMaxTokensToContext` in
 * dist/bundle/chunks/chunk-7O7QKK6A.js). With maxTokens == contextWindow, that clamp asks for
 * ~the whole window as output, and pi's prompt estimate (1 token per 3.5 chars) undershoots the
 * real tokenizer by more than 4096 -> the server computes input+output = limit+1 and answers:
 *   400 litellm.ContextWindowExceededError: requested 1012248 output tokens,
 *   prompt >= 36329 input tokens, total >= 1048577 > 1048576
 * A coding turn never needs more than ~32K output, so the cap costs nothing and keeps hundreds
 * of K of prompt headroom on every Alan model.
 */
const OUTPUT_CAP = 32_768;
/** Prompt headroom kept free below contextWindow when capping maxTokens (output never < 1024). */
const OUTPUT_CTX_RESERVE = 16_384;
const MIN_OUTPUT_TOKENS = 1_024;

const EXT_DIR = fileURLToPath(new URL(".", import.meta.url));
const API_CONFIG_PATH = join(EXT_DIR, "api_config.json");

const CTX_NAMES = [
  "max_input_tokens", // the real field served by the Alan gateway list (262144 for qwen-3.8-27b)
  "context_length",
  "context_window",
  "contextWindow",
  "max_context_length",
  "n_ctx",
  "max_model_len",
  "max_position_embeddings",
];
const OUT_NAMES = [
  "max_output_tokens", // the real field served by the Alan gateway list
  "max_tokens",
  "max_completion_tokens",
  "maxTokens",
  "max_new_tokens",
];
const SUB_KEYS = ["meta", "info", "model_info", "params", "parameters", "openai"];

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────
interface ProbeModel {
  id: string;
  name?: string;
  contextWindow: number;
  maxTokens: number; // SAFE output budget written to models.json (see OUTPUT_CAP)
  maxTokensAdvertised: number; // raw gateway max_output_tokens, kept for the report only
  vision?: boolean; // gateway advertises image input (info.meta.capabilities.vision)
  capabilities?: string[]; // enabled Open WebUI capability flags
  baseModelId?: string; // set when the model is a derivative of another model
  preset?: boolean; // admin-created model (Open WebUI preset)
  active?: boolean; // info.is_active
  ownedBy?: string;
  provider?: string;
  created?: string; // creation date (UTC), from created / created_at epoch
}

interface AlanModelEntry {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
}

interface AlanProvider {
  baseUrl: string;
  api: string;
  apiKey: string;
  models: AlanModelEntry[];
  [key: string]: unknown;
}

interface ModelsJson {
  providers?: Record<string, unknown>;
  [key: string]: unknown;
}

interface SettingsJson {
  [key: string]: unknown;
}

/**
 * Everything one probe produced, so the report can state exactly what came in and what went out.
 */
interface ProbeResult {
  models: ProbeModel[]; // de-duplicated, filtered, gateway order: EXACTLY what gets written
  rawCount: number; // entries the gateway returned, before any drop
  duplicates: string[]; // ids seen more than once (first occurrence kept)
  filtered: string[]; // ids dropped by the service filter (see extractModels)
}

/** Facts about one completed run, consumed by the report builder. */
interface RunTrace {
  stamp: string;
  baseUrl: string;
  rawCount: number;
  duplicates: string[];
  filtered: string[];
  previousCount: number;
  selectedId: string;
  applied: boolean;
  modelsPath: string;
  settingsPath: string;
  backups: string[];
  reportPath: string | null;
}

class AlanHttpError extends Error {
  status?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Small utilities
// ─────────────────────────────────────────────────────────────────────────────
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanBaseUrl(): string {
  const raw = (env.ALAN_BASE_URL ?? DEFAULT_BASE_URL).trim();
  if (!raw) return DEFAULT_BASE_URL;
  return raw.replace(/\/+$/, "");
}

function nowStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Token formatting kept IDENTICAL to pi's own `formatTokenCount` (dist/cli/list-models.js):
 * base 1000, suffixes K/M. 262144 → "262.1K", 1048576 → "1M", 32768 → "32.8K".
 * Coherence rule: every number /ALAN_connector prints must read the same as `pi --list-models`.
 */
function kText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "?";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return m % 1 === 0 ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    const k = n / 1_000;
    return k % 1 === 0 ? `${k}K` : `${k.toFixed(1)}K`;
  }
  return String(n);
}

/**
 * The value written to models.json `name`.
 * pi's /model selector renders `<id>  (<name>) [provider]` and HIDES the name when pi's
 * getDistinctModelName() decides it only restates the id — so `name` must carry the DISPLAY
 * name only (never the id, never a token count): the id is already printed by /model, and
 * limits live in the `contextWindow`/`maxTokens` fields (`pi --list-models` has columns for them).
 */
/**
 * Replica of pi's own getDistinctModelName() (dist/modes/interactive/model-search.js): a name is
 * displayed only when it carries words the id does not. Same rule here, so we never write a name
 * pi would silently hide.
 */
function piDistinctName(id: string, name: string | undefined): string | undefined {
  const raw = name?.trim();
  if (!raw) return undefined;
  const split = (v: string) => v.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const idWords = split(id);
  const idTokens = new Set(idWords);
  const compactId = idWords.join("");
  const isCovered = (w: string) => idTokens.has(w) || (w.length > 1 && compactId.includes(w));
  return split(raw).every(isCovered) ? undefined : raw;
}

/**
 * Specs for the `name` field: `<IN> in / <OUT> out` (+ `vision`).
 *
 * WHY the name carries them: pi's /model selector renders
 *   `→ ✓ <id> (<name>) [provider] · default`   plus a `Model Name: <name>` footer and the search
 * text, and NOTHING else — it never shows contextWindow, maxTokens or image input, and there is no
 * setting to add them (verified in dist/modes/interactive/components/model-selector.js). `name` is
 * therefore the only channel through which a model's specs can appear inside /model. Safe side
 * effect: the words become searchable (`/model vision`), and the status bar is untouched because
 * the footer prints `model.id`, not the name (dist/modes/interactive/components/footer.js).
 * `pi --list-models` remains the tabular view (context / max-out / images columns).
 */
function modelSpecs(model: ProbeModel): string[] {
  return [
    `${kText(model.contextWindow)} in / ${kText(model.maxTokens)} out`,
    // "vision?" — the QUESTION MARK is deliberate: the gateway sets
    // info.meta.capabilities.vision on EVERY entry (the embedding model ares-bge-m3 included), and
    // we do NOT write `input: ["text","image"]` from it, so pi keeps rejecting image attachments
    // for these models (`pi --list-models` images column stays `no`). A bare "vision" would be a
    // capability claim pi cannot honour; "vision?" says "advertised, unverified".
    model.vision ? "vision?" : "",
  ].filter(Boolean);
}

/** The `name` written to models.json: distinct gateway name, then the specs. */
function displayModelName(id: string, name: string | undefined, specs: string[] = []): string {
  return [piDistinctName(id, name), ...specs].filter(Boolean).join(" · ");
}

/**
 * Picker row, deliberately shaped like pi's /model row (`<id>  (<name>)`) so the two lists are
 * read the same way, then extended with the limits /model does not show.
 */
function pickLabel(model: ProbeModel): string {
  const nameNote = model.name && model.name !== model.id ? `  (${model.name})` : "";
  const vis = model.vision ? " · vision" : "";
  return `${model.id}${nameNote}  (${kText(model.contextWindow)} in / ${kText(model.maxTokens)} out${vis})`;
}

function toPositiveInt(value: unknown): number | null {
  if (typeof value === "number") {
    if (Number.isFinite(value) && value > 0) return Math.floor(value);
    return null;
  }
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

function extractLimit(entry: unknown, names: string[], fallback: number): number {
  if (!isRecord(entry)) return fallback;

  for (const name of names) {
    const v = toPositiveInt(entry[name]);
    if (v !== null) return v;
  }

  for (const subKey of SUB_KEYS) {
    const sub = entry[subKey];
    if (!isRecord(sub)) continue;
    for (const name of names) {
      const v = toPositiveInt(sub[name]);
      if (v !== null) return v;
    }
  }

  return fallback;
}

/**
 * Output budget to write into models.json for one model.
 * Rule: never above OUTPUT_CAP, and never above contextWindow - OUTPUT_CTX_RESERVE, so the
 * request always keeps real prompt headroom instead of demanding the whole window as output.
 * (Tiny-context entries such as an embedding model keep their own small advertised value.)
 */
function safeMaxTokens(advertisedOut: number, contextWindow: number): number {
  const ceiling = Math.min(advertisedOut, OUTPUT_CAP);
  const ctxRoom = Math.max(MIN_OUTPUT_TOKENS, contextWindow - OUTPUT_CTX_RESERVE);
  return Math.max(1, Math.min(ceiling, ctxRoom));
}

function extractBool(entry: unknown, paths: string[][]): boolean | undefined {
  if (!isRecord(entry)) return undefined;
  for (const path of paths) {
    let cur: unknown = entry;
    let ok = true;
    for (const seg of path) {
      if (isRecord(cur) && seg in cur) cur = cur[seg];
      else { ok = false; break; }
    }
    if (!ok) continue;
    if (typeof cur === "boolean") return cur;
    if (typeof cur === "number" && cur === 1) return true;
    if (typeof cur === "string" && /^(true|yes|1)$/i.test(cur.trim())) return true;
  }
  return undefined;
}

function extractString(entry: unknown, paths: string[][]): string | undefined {
  if (!isRecord(entry)) return undefined;
  for (const path of paths) {
    let cur: unknown = entry;
    let ok = true;
    for (const seg of path) {
      if (isRecord(cur) && seg in cur) cur = cur[seg];
      else { ok = false; break; }
    }
    if (ok && typeof cur === "string" && cur.trim()) return cur.trim();
  }
  return undefined;
}

function extractCapabilities(entry: unknown): string[] | undefined {
  if (!isRecord(entry)) return undefined;
  const found = new Set<string>();
  const visit = (o: unknown) => {
    if (!isRecord(o)) return;
    for (const [k, v] of Object.entries(o)) {
      if (k === "capabilities" && isRecord(v)) {
        for (const [cap, on] of Object.entries(v)) {
          if (on === true || on === 1 || on === "true" || on === "yes") found.add(cap);
        }
      } else {
        visit(v);
      }
    }
  };
  visit(entry);
  return found.size > 0 ? [...found].sort() : undefined;
}

function extractEpochDate(entry: unknown, paths: string[][]): string | undefined {
  if (!isRecord(entry)) return undefined;
  for (const path of paths) {
    let cur: unknown = entry;
    let ok = true;
    for (const seg of path) {
      if (isRecord(cur) && seg in cur) cur = cur[seg];
      else { ok = false; break; }
    }
    if (!ok) continue;
    if (typeof cur === "number" && Number.isFinite(cur) && cur > 0) {
      const d = new Date(cur * 1000);
      if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    }
    if (typeof cur === "string" && cur.trim()) {
      const n = Number(cur);
      if (Number.isFinite(n) && n > 0) {
        const d = new Date(n * 1000);
        if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
      }
      return cur.trim();
    }
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP probe
// ─────────────────────────────────────────────────────────────────────────────
async function fetchModels(baseUrl: string, apiKey: string | undefined): Promise<unknown> {
  const fetchFn = (globalThis as { fetch?: unknown }).fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("Node fetch is not available in this runtime.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await (fetchFn as (url: string, init: any) => Promise<any>)(`${baseUrl}/models`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });

    if (!res.ok) {
      const err = new Error(`Alan API request failed with HTTP ${res.status}`) as AlanHttpError;
      err.status = res.status;
      throw err;
    }

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Alan /models response was not valid JSON.");
    }
  } catch (e) {
    if (e instanceof AlanHttpError) throw e;

    const maybeStatus = (e as any)?.status ?? (e as any)?.cause?.status;
    if (typeof maybeStatus === "number") {
      const err = new Error(`Alan API request failed with HTTP ${maybeStatus}`) as AlanHttpError;
      err.status = maybeStatus;
      throw err;
    }

    if ((e as Error).name === "AbortError") {
      throw new Error(`Alan /models request timed out after ${FETCH_TIMEOUT_MS / 1000} s.`);
    }

    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Needles from ALAN_EXCLUDE_MODELS: lower-case, trimmed, empty entries removed. */
function exclusionNeedles(): string[] {
  return (env[ENV_EXCLUDE_MODELS] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function listOr(items: string[]): string {
  return items.length === 0 ? "(none)" : items.join(", ");
}

/** Human-readable "previous → written" delta for the widget line and the report. */
function deltaText(previous: number, next: number): string {
  if (previous <= 0) return "(first write)";
  const d = next - previous;
  if (d === 0) return "(unchanged)";
  return d > 0 ? `(+${d} vs previous)` : `(${d} vs previous)`;
}

function extractModels(response: unknown): ProbeResult {
  let list: unknown[] | undefined;

  if (Array.isArray(response)) {
    list = response;
  } else if (isRecord(response)) {
    if (Array.isArray(response.data)) list = response.data as unknown[];
    else if (Array.isArray(response.models)) list = response.models as unknown[];
  }

  if (!list || list.length === 0) {
    throw new Error("Alan /models returned no usable model list.");
  }

  const all: ProbeModel[] = [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) continue;

    // One id = one entry in models.json. A gateway that repeats an id must not produce a
    // duplicated model list (pi would show the same model twice in /model).
    const id = entry.id.trim();
    if (seen.has(id)) {
      duplicates.push(id);
      continue;
    }
    seen.add(id);

    const contextWindow = extractLimit(entry, CTX_NAMES, DEFAULT_CONTEXT_WINDOW);
    const maxTokensAdvertised = extractLimit(entry, OUT_NAMES, DEFAULT_MAX_TOKENS);

    all.push({
      id,
      name: typeof entry.name === "string" ? entry.name : undefined,
      contextWindow,
      maxTokens: safeMaxTokens(maxTokensAdvertised, contextWindow),
      maxTokensAdvertised,
      vision: extractBool(entry, [
        ["vision"],
        ["openai", "vision"],
        ["info", "meta", "capabilities", "vision"],
        ["meta", "capabilities", "vision"],
        ["capabilities", "vision"],
      ]),
      capabilities: extractCapabilities(entry),
      baseModelId: extractString(entry, [["base_model_id"], ["info", "base_model_id"]]),
      preset: extractBool(entry, [["preset"]]),
      active: extractBool(entry, [["is_active"], ["info", "is_active"]]),
      ownedBy: extractString(entry, [["owned_by"]]),
      provider: extractString(entry, [["provider"]]),
      created: extractEpochDate(entry, [["created"], ["info", "created_at"]]),
    });
  }

  if (all.length === 0) {
    throw new Error("Alan /models response contained no model entries with a valid id.");
  }

  // ALAN serves NO type/task/description field (verified live on the gateway: object=model, no type,
  // identical capabilities for every entry, empty description), so there is no server-side way to
  // tell a chat model from an embedding one — ares-bge-m3 is listed exactly like qwen-3.8-27b.
  // The only honest filter is local, driven by ALAN_EXCLUDE_MODELS; it is empty by default, so
  // nothing is hidden unless the operator asks for it, and every dropped id is named in the report.
  const exclude = exclusionNeedles();
  const filtered: string[] = [];
  const models = all.filter((m) => {
    const idLower = m.id.toLowerCase();
    if (exclude.length === 0 || !exclude.some((needle) => idLower.includes(needle))) return true;
    filtered.push(`${m.id} [${ENV_EXCLUDE_MODELS}]`);
    return false;
  });

  if (models.length === 0) {
    throw new Error(
      `Alan /models returned ${all.length} model(s) and all of them matched ${ENV_EXCLUDE_MODELS} — nothing to write.`
    );
  }

  return { models, rawCount: list.length, duplicates, filtered };
}

// ─────────────────────────────────────────────────────────────────────────────
// Model report file (non-secret, rewritten on every run)
// ─────────────────────────────────────────────────────────────────────────────
const REPORT_PATH = join(EXT_DIR, "alan_models_report.txt");

function buildReport(models: ProbeModel[], trace: RunTrace): string {
  const lines: string[] = [];
  lines.push(`=== ALAN (UGA) available models — generated by /${COMMAND_NAME} ===`);
  lines.push(`Generated : ${trace.stamp}`);
  lines.push(`Base URL  : ${trace.baseUrl}`);
  lines.push(`Provider  : ${PROVIDER_ID} (models.json)`);
  lines.push("");
  lines.push("RUN — this file is written AFTER the config write, so it describes what models.json got:");
  lines.push(`  gateway returned  : ${trace.rawCount} entr${trace.rawCount === 1 ? "y" : "ies"}`);
  lines.push(`  duplicates dropped: ${listOr(trace.duplicates)}`);
  lines.push(`  filtered out      : ${listOr(trace.filtered)}  (${ENV_EXCLUDE_MODELS}, empty by default)`);
  lines.push(`  previous list     : ${trace.previousCount} model(s)`);
  lines.push(`  written           : ${models.length} model(s)  ${deltaText(trace.previousCount, models.length)}`);
  lines.push(`  default model     : ${trace.selectedId}  (settings.json defaultProvider=${PROVIDER_ID})`);
  lines.push(`  hot-applied       : ${trace.applied ? "yes — running session switched" : "no — open /model to select"}`);
  lines.push(`  files             : ${trace.modelsPath}`);
  lines.push(`                      ${trace.settingsPath}`);
  lines.push(`                      ${REPORT_PATH}`);
  if (trace.backups.length > 0) lines.push(`  backups           : ${trace.backups.join(", ")}`);
  lines.push("");
  lines.push("Field legend (source of each value):");
  lines.push("  contextWindow : max INPUT tokens advertised by the gateway");
  lines.push("                  (max_input_tokens / max_model_len / n_ctx / ...; DEFAULT_CONTEXT_WINDOW");
  lines.push("                  when none is advertised, so this value is never '?')");
  lines.push("  maxTokens     : max OUTPUT tokens WRITTEN to models.json (the value pi enforces)");
  lines.push(`                  capped at ${OUTPUT_CAP} and at contextWindow - ${OUTPUT_CTX_RESERVE}, because the`);
  lines.push("                  gateway advertises max_output_tokens == max_input_tokens (a litellm");
  lines.push("                  routing artifact). Asking for the whole window as output makes the");
  lines.push("                  server reject the request (400 ContextWindowExceededError).");
  lines.push("  advertised out: the raw max_output_tokens from the gateway, before that cap");
  lines.push("  vision        : gateway advertises image input (info.meta.capabilities.vision).");
  lines.push("                  WARNING: the gateway advertises it for EVERY entry — including the");
  lines.push("                  embedding model ares-bge-m3 — so treat it as indicative only.");
  lines.push("  capabilities  : enabled Open WebUI capability flags (info.meta.capabilities.*)");
  lines.push("  derived from  : base_model_id when the model is a derivative of another model");
  lines.push("  active        : info.is_active");
  lines.push("  created       : model creation date (UTC)");
  lines.push("Token counts use pi's own units (base 1000, K/M) so they match `pi --list-models`:");
  lines.push("262144 prints as 262.1K there and here. '?' = the gateway did not advertise a value.");
  lines.push("When a limit is not advertised, the extension falls back to a documented default instead of");
  lines.push("printing '?': those defaults are listed in the field legend above and in the source.");
  lines.push("This file never contains the API key.");
  lines.push("");
  models.forEach((m, i) => {
    lines.push(`${i + 1}) ${m.id}`);
    lines.push(`   name          : ${m.name ?? m.id}`);
    lines.push(`   contextWindow : ${m.contextWindow} tokens (${kText(m.contextWindow)})`);
    const capped = m.maxTokensAdvertised !== m.maxTokens ? `   [advertised ${m.maxTokensAdvertised}]` : "";
    lines.push(`   maxTokens     : ${m.maxTokens} tokens (${kText(m.maxTokens)})${capped}`);
    lines.push(`   advertised out: ${m.maxTokensAdvertised} tokens (${kText(m.maxTokensAdvertised)})`);
    lines.push(`   vision        : ${m.vision === undefined ? "?" : m.vision ? "yes" : "no"}`);
    lines.push(`   capabilities  : ${m.capabilities ? m.capabilities.join(", ") : "?"}`);
    lines.push(`   derived from  : ${m.baseModelId ?? "-"}`);
    lines.push(`   active        : ${m.active === undefined ? "?" : m.active ? "yes" : "no"}`);
    lines.push(`   created       : ${m.created ?? "?"}`);
    if (m.ownedBy || m.provider) {
      lines.push(`   owned_by      : ${m.ownedBy ?? "?"}  (provider: ${m.provider ?? "?"})`);
    }
    lines.push("");
  });
  lines.push("NOT exposed by this gateway (would need admin access / per-model endpoints):");
  lines.push("  - pricing / cost per token, rate limits (RPM/TPM), GPU type, quantization");
  lines.push("  - latency, benchmark scores, or reasoning-effort support");
  lines.push("  - per-model details (GET /models/{id} returns the web app, not JSON)");
  return lines.join("\n");
}

function writeReport(models: ProbeModel[], trace: RunTrace): string | null {
  try {
    const content = buildReport(models, trace);
    writeFileSync(REPORT_PATH, content, "utf8");
    return REPORT_PATH;
  } catch {
    return null; // non-fatal: the report is an extra artifact, never blocks the connector
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Config writer
// ─────────────────────────────────────────────────────────────────────────────
function loadStoredApiKey(): string | undefined {
  try {
    if (!existsSync(API_CONFIG_PATH)) return undefined;
    const raw = readFileSync(API_CONFIG_PATH, "utf8").trim();
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { apiKey?: unknown };
    if (typeof parsed.apiKey === "string" && parsed.apiKey.trim()) {
      return parsed.apiKey.trim();
    }
  } catch {
    // Ignore unreadable/corrupt local key file; the command can still ask for a key.
  }
  return undefined;
}

function saveStoredApiKey(key: string): void {
  try {
    // mode 0o600 is applied on POSIX systems; on Windows the file remains user-local.
    writeFileSync(API_CONFIG_PATH, JSON.stringify({ apiKey: key }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    // Non-fatal: the connector can still continue even if persistence fails.
  }
}

function loadExistingProviderKey(): string | undefined {
  try {
    const agentDir = resolvePiAgentDir();
    const modelsPath = join(agentDir, "models.json");
    if (!existsSync(modelsPath)) return undefined;
    const raw = readFileSync(modelsPath, "utf8").trim();
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { providers?: Record<string, { apiKey?: unknown }> };
    const key = parsed.providers?.[PROVIDER_ID]?.apiKey;
    if (typeof key === "string" && key.trim()) return key.trim();
  } catch {
    // Ignore unreadable provider config; the command can still ask for a key.
  }
  return undefined;
}

function resolvePiAgentDir(): string {
  if (env.OBSERVATION_ONLY_DIR?.trim()) return env.OBSERVATION_ONLY_DIR.trim();
  if (env.PI_CODING_AGENT_DIR?.trim()) return env.PI_CODING_AGENT_DIR.trim();
  if (env.USERPROFILE?.trim()) return join(env.USERPROFILE.trim(), ".pi", "agent");
  if (env.HOME?.trim()) return join(env.HOME.trim(), ".pi", "agent");
  throw new Error(
    "Cannot resolve pi agent dir: OBSERVATION_ONLY_DIR, PI_CODING_AGENT_DIR, USERPROFILE and HOME are all unset."
  );
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  const raw = readFileSync(path, "utf8");
  if (raw.trim() === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch (e) {
    throw new Error(`Cannot parse ${path}: ${(e as Error).message}`);
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function latestBackupFor(path: string): string | null {
  const dir = dirname(path);
  const base = basename(path);
  try {
    const candidates = readdirSync(dir)
      .filter((name) => name.startsWith(`${base}.bak_`) && /\.bak_\d{8}_\d{6}$/.test(name))
      .sort()
      .reverse();
    if (candidates.length === 0) return null;
    return join(dir, candidates[0]);
  } catch {
    return null;
  }
}

function filesHaveSameContent(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

function backupFile(path: string, timestamp: string): string | null {
  if (!existsSync(path)) return null;

  const latest = latestBackupFor(path);
  if (latest && filesHaveSameContent(path, latest)) {
    return latest;
  }

  const bak = `${path}.bak_${timestamp}`;
  copyFileSync(path, bak);
  return bak;
}

function restoreFile(backup: string | null, target: string): void {
  if (backup) {
    if (existsSync(backup)) {
      copyFileSync(backup, target);
    } else {
      try {
        unlinkSync(target);
      } catch {
        // ignore
      }
    }
  } else {
    try {
      unlinkSync(target);
    } catch {
      // ignore
    }
  }
}

/** Reads the model id currently wired for this provider (or the global default). */
function loadCurrentSelection(agentDir: string): { provider?: string; model?: string } {
  try {
    const settingsJson = readJson<SettingsJson>(join(agentDir, "settings.json"), {});
    const model = typeof settingsJson.defaultModel === "string" ? settingsJson.defaultModel : undefined;
    const provider = typeof settingsJson.defaultProvider === "string" ? settingsJson.defaultProvider : undefined;
    return { provider, model };
  } catch {
    return {};
  }
}

function loadProviderModelIds(agentDir: string): string[] {
  try {
    const modelsJson = readJson<ModelsJson>(join(agentDir, "models.json"), {});
    const provider = modelsJson.providers?.[PROVIDER_ID];
    if (!isRecord(provider) || !Array.isArray(provider.models)) return [];
    return (provider.models as any[])
      .filter((m) => isRecord(m) && typeof m.id === "string")
      .map((m) => m.id as string);
  } catch {
    return [];
  }
}

/** Ids dropped on purpose by the service filter, parsed out of the "id [reason]" entries. */
function filteredIds(filtered: string[]): Set<string> {
  return new Set(filtered.map((f) => f.split(" [")[0].trim()));
}

/**
 * Gate against a truncated gateway answer silently deleting models.
 * Only an UNEXPLAINED shrink is gated: ids that this very run dropped on purpose (ALAN_EXCLUDE_MODELS)
 * are subtracted first, so configuring a filter never asks for a forced override.
 * A shorter list must be confirmed in the TUI, or forced with ENV_ALLOW_SHRINK=1. In headless mode
 * without the override the run aborts BEFORE any write, so automation never loses models.
 */
async function confirmShrink(
  ctx: any, // ExtensionUIContext: typed loosely so the extension stays a single file
  previous: number,
  next: number,
  explained = 0
): Promise<{ ok: boolean; reason?: string }> {
  if (previous <= 0) return { ok: true };
  const expected = Math.max(0, previous - explained);
  if (next >= expected) return { ok: true };

  const lost = expected - next;
  const because = explained > 0 ? ` (${explained} already dropped on purpose by ${ENV_EXCLUDE_MODELS})` : "";
  const reason =
    `${SERVICE} now lists ${next} model(s) where ${expected} were expected${because}: ${lost} model(s) would be REMOVED from models.json. ` +
    "That is correct when models were retired upstream, and a red flag when the gateway answer is truncated.";

  if (/^(1|true|yes)$/i.test((env[ENV_ALLOW_SHRINK] ?? "").trim())) {
    return { ok: true, reason: `${ENV_ALLOW_SHRINK}=1 — shrink accepted (${previous} → ${next})` };
  }

  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(`${COMMAND_NAME}: model list shrank`, reason);
    return ok ? { ok: true } : { ok: false, reason: `shrink refused (${previous} → ${next}) — nothing written` };
  }

  return { ok: false, reason: `${reason} Re-run with ${ENV_ALLOW_SHRINK}=1 to accept it headless.` };
}

function writeAlanConfig(
  agentDir: string,
  baseUrl: string,
  apiKey: string,
  models: ProbeModel[],
  selectedId: string
): { modelsPath: string; settingsPath: string; backups: string[] } {
  if (!baseUrl) throw new Error("baseUrl is required.");
  if (!apiKey) throw new Error("apiKey is required.");

  const modelsPath = join(agentDir, "models.json");
  const settingsPath = join(agentDir, "settings.json");

  const modelsJson = readJson<ModelsJson>(modelsPath, { providers: {} });
  if (!isRecord(modelsJson)) throw new Error("models.json root must be an object.");
  if (!isRecord(modelsJson.providers) || Array.isArray(modelsJson.providers)) {
    modelsJson.providers = {};
  }

  const settingsJson = readJson<SettingsJson>(settingsPath, {});
  if (!isRecord(settingsJson)) throw new Error("settings.json root must be an object.");

  const newModels: AlanModelEntry[] = models.map((m) => ({
    id: m.id,
    name: displayModelName(m.id, m.name, modelSpecs(m)),
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  }));

  const selected = newModels.find((m) => m.id === selectedId);
  if (!selected) {
    throw new Error(`Selected model '${selectedId}' is not in the probed model list.`);
  }

  const previousAlan = modelsJson.providers?.[PROVIDER_ID];
  const alan: AlanProvider = isRecord(previousAlan) ? { ...(previousAlan as AlanProvider) } : {};
  for (const key of ["baseUrl", "api", "apiKey", "models"]) {
    delete alan[key];
  }
  Object.assign(alan, {
    baseUrl,
    api: "openai-completions",
    apiKey,
    models: newModels,
  });

  modelsJson.providers = {
    ...(modelsJson.providers ?? {}),
    [PROVIDER_ID]: alan,
  };

  settingsJson.defaultProvider = PROVIDER_ID;
  settingsJson.defaultModel = selectedId;

  // Pre-write validation
  if (newModels.length === 0) throw new Error("No models to write.");
  for (const m of newModels) {
    if (m.contextWindow <= 0 || m.maxTokens <= 0) {
      throw new Error(`Model '${m.id}' has non-positive contextWindow/maxTokens.`);
    }
  }

  const timestamp = nowStamp();
  const modelsBackup = backupFile(modelsPath, timestamp);
  const settingsBackup = backupFile(settingsPath, timestamp);

  try {
    writeJson(modelsPath, modelsJson);
    writeJson(settingsPath, settingsJson);
  } catch (e) {
    restoreFile(modelsBackup, modelsPath);
    restoreFile(settingsBackup, settingsPath);
    throw new Error(`Failed to write pi config: ${(e as Error).message}`);
  }

  // Post-write verification: the written list must EQUALS the probed list, id by id, in order,
  // with no duplicate and no leftover — not merely contain the selected id.
  try {
    const modelsAfter = readJson<ModelsJson>(modelsPath, {});
    const settingsAfter = readJson<SettingsJson>(settingsPath, {});
    const alanAfter = modelsAfter.providers?.[PROVIDER_ID];
    const written = isRecord(alanAfter) && Array.isArray(alanAfter.models) ? (alanAfter.models as unknown[]) : [];
    const writtenIds = written.filter(isRecord).map((m) => m.id).filter((id): id is string => typeof id === "string");
    const expectedIds = newModels.map((m) => m.id);
    const sameList =
      writtenIds.length === expectedIds.length &&
      writtenIds.every((id, i) => id === expectedIds[i]) &&
      new Set(writtenIds).size === writtenIds.length;

    const ok =
      isRecord(alanAfter) &&
      alanAfter.baseUrl === baseUrl &&
      alanAfter.api === "openai-completions" &&
      sameList &&
      settingsAfter.defaultProvider === PROVIDER_ID &&
      settingsAfter.defaultModel === selectedId;

    if (!ok) throw new Error("post-write verification failed");
  } catch (e) {
    restoreFile(modelsBackup, modelsPath);
    restoreFile(settingsBackup, settingsPath);
    throw new Error(`Post-write verification failed; previous config restored: ${(e as Error).message}`);
  }

  return {
    modelsPath,
    settingsPath,
    backups: [modelsBackup, settingsBackup].filter((x): x is string => typeof x === "string"),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// TUI model picker
// ─────────────────────────────────────────────────────────────────────────────
function modelPicker(
  models: ProbeModel[],
  theme: any,
  kb: KeybindingsManager,
  tui: any,
  startIndex: number,
  done: (index?: number) => void
): any {
  const MAX_VISIBLE = 10;
  let index = startIndex;

  const visibleStart = (): number =>
    models.length <= MAX_VISIBLE
      ? 0
      : Math.max(0, Math.min(index - Math.floor(MAX_VISIBLE / 2), models.length - MAX_VISIBLE));

  return {
    render() {
      const start = visibleStart();
      const end = Math.min(models.length, start + MAX_VISIBLE);
      const lines = [theme.fg("accent", theme.bold("Select ALAN model"))];

      for (let i = start; i < end; i++) {
        const sel = i === index;
        lines.push(
          `${sel ? theme.fg("accent", "› ") : "  "}${sel ? theme.fg("accent", pickLabel(models[i])) : theme.fg("text", pickLabel(models[i]))}`
        );
      }

      lines.push(theme.fg("dim", `↑/↓ navigate · Enter select · Esc cancel (${models.length} model(s))`));
      return lines;
    },
    invalidate() {
      tui.requestRender();
    },
    handleInput(data: string) {
      if (kb.matches(data, "tui.select.up")) {
        index = index <= 0 ? models.length - 1 : index - 1;
      } else if (kb.matches(data, "tui.select.down")) {
        index = (index + 1) % models.length;
      } else if (kb.matches(data, "tui.select.confirm")) {
        done(index);
        return;
      } else if (kb.matches(data, "tui.select.cancel")) {
        done(undefined);
        return;
      }
      tui.requestRender();
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Command
// ─────────────────────────────────────────────────────────────────────────────
export default function (pi: ExtensionAPI) {
  pi.registerCommand(COMMAND_NAME, {
    description:
      "Self-contained ALAN (UGA) service <> pi connector implemented entirely in TypeScript. " +
      "It probes {baseUrl}/models directly and REBUILDS providers.alan.models from scratch on every " +
      "run (no append, no stale model): duplicate ids and ids matching ALAN_EXCLUDE_MODELS are " +
      "dropped, a SHORTER list needs an interactive confirmation or ALAN_ALLOW_SHRINK=1, and an " +
      "empty/failed probe aborts before any write. It shows a model picker below the prompt (starting " +
      "on the model currently wired for alan), writes providers.alan into ~/.pi/agent/models.json " +
      "(other providers untouched) and defaultProvider/defaultModel into " +
      "~/.pi/agent/settings.json (with .bak_yyyyMMdd_HHmmss backups), and hot-applies the selected " +
      "model to the running session when possible. AFTER a successful write it rewrites " +
      "alan_models_report.txt (next to this extension) with the run trace — entries received, " +
      "duplicates/filters dropped, previous vs written count — plus context window, max output " +
      "tokens, vision and capabilities per model; the report never contains the API key. " +
      "Uses no PowerShell scripts and no probe_result.json. " +
      "If no key is supplied, it reads ALAN_API_KEY, then api_config.json next to this extension, then " +
      "the existing providers.alan.apiKey value in models.json. Keys supplied as an argument or entered " +
      "interactively are saved to api_config.json so they are not required every time.",
    getArgumentCompletions: () => [],
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      if (parts.length > 1 || (parts.length === 1 && parts[0].startsWith("-"))) {
        throw new Error(`no arguments accepted — /${COMMAND_NAME} [<apiKey>]`);
      }

      const argKey = parts.length === 1 ? parts[0] : undefined;
      const envKey = env.ALAN_API_KEY?.trim() || undefined;
      const storedKey = loadStoredApiKey();
      const providerKey = loadExistingProviderKey();

      let apiKey: string | undefined;
      let keySource: "arg" | "env" | "stored" | "provider" | "prompt" | undefined;

      if (argKey) {
        apiKey = argKey;
        keySource = "arg";
      } else if (envKey) {
        apiKey = envKey;
        keySource = "env";
      } else if (storedKey) {
        apiKey = storedKey;
        keySource = "stored";
      } else if (providerKey) {
        apiKey = providerKey;
        keySource = "provider";
      }

      const baseUrl = cleanBaseUrl();

      const doProbe = async (key?: string) => {
        const response = await fetchModels(baseUrl, key);
        return extractModels(response);
      };

      let probe: ProbeResult | undefined;

      try {
        probe = await doProbe(apiKey);
      } catch (e) {
        const status = (e as AlanHttpError).status;
        const authRejected = status === 401 || status === 403;
        const shouldAsk = ctx.hasUI && authRejected && (!apiKey || keySource !== "arg");

        if (shouldAsk) {
          const prompt = apiKey
            ? "The stored ALAN API key was rejected. Enter a new key:"
            : "ALAN (UGA) API key";
          const key = await ctx.ui.input(prompt, "");
          if (!key) {
            ctx.ui.notify(`/${COMMAND_NAME}: no API key provided — nothing written`, "warning");
            return;
          }
          apiKey = key.trim();
          keySource = "prompt";
          try {
            probe = await doProbe(apiKey);
          } catch (e2) {
            throw new Error(`Alan API request failed after entering key: ${(e2 as Error).message}`);
          }
        } else if (authRejected) {
          if (!apiKey) {
            throw new Error(`API key required — paste it as the only argument: /${COMMAND_NAME} <apiKey>`);
          }
          throw new Error(`Alan API request failed with HTTP ${status} — check the API key.`);
        } else {
          throw e;
        }
      }

      // If the probe succeeded without a key, we still need one to make the provider usable in pi.
      if (!apiKey) {
        if (ctx.hasUI) {
          const key = await ctx.ui.input("ALAN (UGA) API key", "");
          if (!key) {
            ctx.ui.notify(`/${COMMAND_NAME}: no API key provided — nothing written`, "warning");
            return;
          }
          apiKey = key.trim();
          keySource = "prompt";
          try {
            probe = await doProbe(apiKey);
          } catch (e2) {
            throw new Error(`Alan API request failed after entering key: ${(e2 as Error).message}`);
          }
        } else {
          throw new Error(`API key required — paste it as the only argument: /${COMMAND_NAME} <apiKey>`);
        }
      }

      if (!probe) {
        throw new Error("No models were retrieved from Alan.");
      }

      // Persist explicitly provided keys so the next run does not need the key again.
      if ((keySource === "arg" || keySource === "prompt") && apiKey) {
        saveStoredApiKey(apiKey);
      }

      const models = probe.models; // fresh list: de-duplicated, filtered, replaced as a whole
      if (models.length === 0) {
        throw new Error("Alan /models returned no usable models.");
      }

      const agentDir = resolvePiAgentDir();
      const previousIds = loadProviderModelIds(agentDir);
      const previous = previousIds.length;
      const deliberate = filteredIds(probe.filtered);
      const explained = previousIds.filter((id) => deliberate.has(id)).length;

      // List-hygiene gate: an unintended shrink is confirmed or forced, never written silently.
      const shrink = await confirmShrink(ctx, previous, models.length, explained);
      if (!shrink.ok) {
        const line = `[${WIDGET_KEY}] ${shrink.reason}`;
        if (ctx.hasUI) {
          ctx.ui.notify(`/${COMMAND_NAME}: ${shrink.reason}`, "warning");
          ctx.ui.setWidget(WIDGET_KEY, [line], { placement: "belowEditor" });
        } else {
          console.log(line);
        }
        return;
      }
      if (shrink.reason && ctx.hasUI) {
        ctx.ui.notify(`/${COMMAND_NAME}: ${shrink.reason}`, "warning");
      }

      // Start the picker on the model currently wired for this provider, when it is still listed.
      let startIndex = 0;
      const current = loadCurrentSelection(agentDir);
      const knownIds = loadProviderModelIds(agentDir);
      const preferredId =
        current.provider === PROVIDER_ID && current.model && models.some((m) => m.id === current.model)
          ? current.model
          : knownIds.find((id) => models.some((m) => m.id === id));
      if (preferredId) {
        const idx = models.findIndex((m) => m.id === preferredId);
        if (idx >= 0) startIndex = idx;
      }

      let modelIndex: number | undefined;
      if (ctx.hasUI && models.length > 1) {
        modelIndex = await ctx.ui.custom<number | undefined>(
          (tui: any, theme: any, kb: KeybindingsManager, done: (i?: number) => void) =>
            modelPicker(models, theme, kb, tui, startIndex, done)
        );
        if (modelIndex === undefined) {
          ctx.ui.notify(
            `/${COMMAND_NAME}: cancelled — nothing written (models.json unchanged, previous report kept)`,
            "warning"
          );
          return;
        }
      } else {
        modelIndex = startIndex;
      }

      const selected = models[modelIndex];
      if (!selected) {
        throw new Error(`Selected model index ${modelIndex} is not in the probed model list.`);
      }

      const write = writeAlanConfig(agentDir, baseUrl, apiKey, models, selected.id);

      let applied = false;
      try {
        const registry = (ctx as any).modelRegistry;
        await registry.refresh();
        const live = registry.find(PROVIDER_ID, selected.id);
        if (live) {
          applied = Boolean(await pi.setModel(live));
        }
      } catch {
        // Non-fatal: config is already written.
      }

      // Report LAST: it is the trace of a COMPLETED write, never of an intention.
      const trace: RunTrace = {
        stamp: nowStamp(),
        baseUrl,
        rawCount: probe.rawCount,
        duplicates: probe.duplicates,
        filtered: probe.filtered,
        previousCount: previous,
        selectedId: selected.id,
        applied,
        modelsPath: write.modelsPath,
        settingsPath: write.settingsPath,
        backups: write.backups,
        reportPath: null,
      };
      trace.reportPath = writeReport(models, trace);
      const reportPath = trace.reportPath;

      const delta = deltaText(previous, models.length);
      const reportNote = reportPath ? ` — report: ${reportPath}` : " — report: not saved";
      const resultLine = applied
        ? `[${WIDGET_KEY}] ALAN active: ${selected.id} — ${models.length} model(s) ${delta} — no restart needed${reportNote}`
        : `[${WIDGET_KEY}] ALAN config written: ${selected.id} — ${models.length} model(s) ${delta} — open /model to select${reportNote}`;

      const dropped = [
        ...probe.duplicates.map((d) => `${d} (duplicate)`),
        ...probe.filtered.map((f) => `${f} (filtered)`),
      ];
      const lines = dropped.length > 0 ? [resultLine, `[${WIDGET_KEY}] dropped: ${dropped.join(", ")}`] : [resultLine];

      if (ctx.hasUI) {
        ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "belowEditor" });
      } else {
        console.log(lines.join("\n"));
      }
    },
  });
}
