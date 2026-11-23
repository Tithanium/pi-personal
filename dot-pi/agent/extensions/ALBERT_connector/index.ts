/**
 * ALBERT_connector — /ALBERT_connector (fully self-contained TypeScript implementation)
 *
 * Sibling of /ALAN_connector, for a DIFFERENT service: the interministerial French State
 * "Albert API" (DINUM / Etalab), OpenAI-compatible.
 *   origin          : https://albert.api.etalab.gouv.fr
 *   OpenAI base url : https://albert.api.etalab.gouv.fr/v1   (this extension's default baseUrl)
 *   docs            : https://guides.ia.numerique.gouv.fr/albert-api
 *   playground/keys : https://albert.playground.etalab.gouv.fr  (API Keys → Create key)
 *
 * This extension is intentionally shipped as a single file:
 *   ~/.pi/agent/extensions/ALBERT_connector/index.ts
 *
 * It ships as a single file. At runtime it creates two files next to index.ts:
 *   api_config.json          — local SECRET, persists the API key after first use
 *   albert_models_report.txt — NON-secret: full model list + main properties
 *                              (context window, max output tokens, vision, costs, aliases)
 *                              + the /me account and rate limits; rewritten on every run.
 * (ALAN keeps its own api_config.json + alan_models_report.txt in its own folder — the two never share state.)
 *
 * It does NOT use:
 *   - PowerShell scripts
 *   - external .ps1 / .cmd / .bat helpers
 *   - probe_result.json
 *   - external log files
 *
 * What it does:
 *   1. Calls GET {baseUrl}/models directly from Node.
 *   2. Keeps only chat-capable models (type text-generation / image-text-to-text).
 *   3. Writes albert_models_report.txt (model list + properties for an informed choice).
 *   4. Lets the user pick a model in a TUI picker (or defaults to the first model in headless mode).
 *   5. Writes providers.albert into ~/.pi/agent/models.json (never touching providers.alan).
 *   6. Sets defaultProvider/defaultModel in ~/.pi/agent/settings.json.
 *   7. Creates timestamped .bak_yyyyMMdd_HHmmss backups before writing, unless the
 *      latest existing backup already has identical content (avoids redundant backups).
 *   8. Hot-applies the selected model to the running session when possible.
 *   9. Reuses the stored API key from api_config.json (or existing models.json) on later runs.
 *  10. Best-effort GET {baseUrl}/me → shows the key owner + worst-case account rate limits.
 *
 * NOTHING in this file reads, writes or imports the ALAN connector.
 */

import type { ExtensionAPI, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, writeFileSync, copyFileSync, unlinkSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────
const PROVIDER_ID = "albert";
const WIDGET_KEY = "ALBERT_connector";
const COMMAND_NAME = "ALBERT_connector";

/** Albert's OpenAI-compatible base. pi's openai-completions client appends "/chat/completions". */
const DEFAULT_BASE_URL = "https://albert.api.etalab.gouv.fr/v1";

/**
 * Fallback context window. Every documented Albert `text-generation` model exposes
 * 131072–262144 tokens; the API reports the real value in `max_context_length`.
 */
const DEFAULT_CONTEXT_WINDOW = 131_072;
/** Hard ceiling for the generated maxTokens value when the API reports no output limit. */
const DEFAULT_MAX_TOKENS = 32_768;
const FETCH_TIMEOUT_MS = 20_000;

/**
 * Model types that can serve POST /v1/chat/completions.
 * Albert's ModelType enum: text-generation | image-text-to-text | image-to-text |
 * text-embeddings-inference | text-classification | automatic-speech-recognition.
 */
const CHAT_MODEL_TYPES = ["text-generation", "image-text-to-text"];

const EXT_DIR = fileURLToPath(new URL(".", import.meta.url));
const API_CONFIG_PATH = join(EXT_DIR, "api_config.json");

/** `max_context_length` is Albert's real field — it is checked first. */
const CTX_NAMES = [
  "max_context_length",
  "context_length",
  "context_window",
  "contextWindow",
  "max_context_tokens",
  "n_ctx",
  "max_model_len",
  "max_position_embeddings",
];
const OUT_NAMES = [
  "max_output_tokens",
  "max_completion_tokens",
  "max_tokens",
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
  type?: string;
  contextWindow: number;
  maxTokens: number;
  /** true when maxTokens was DERIVED from the context window (Albert reports no output limit). */
  maxTokensDerived?: boolean;
  input?: Array<"text" | "image">;
  costInput?: number;
  costOutput?: number;
  aliases?: string[];
  ownedBy?: string;
  created?: string;
}

interface AlbertModelEntry {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  input?: Array<"text" | "image">;
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  [key: string]: unknown;
}

interface AlbertProvider {
  baseUrl: string;
  api: string;
  apiKey: string;
  models: AlbertModelEntry[];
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
 * Best-effort result of GET {baseUrl}/me — never required for the write to succeed.
 */
interface AccountInfo {
  email?: string;
  organizationId?: number;
  permissions?: string[];
  limits?: Array<{ type: string; value: number | null; routerId?: number }>;
}

/** Worst-case (smallest) and best-case (largest) value per limit type across ALL routers. */
function limitRanges(limits: AccountInfo["limits"]): Array<{ type: string; min: number; max: number }> {
  const byType = new Map<string, number[]>();
  for (const l of limits ?? []) {
    if (l.value === null || !Number.isFinite(l.value)) continue;
    const key = l.type || "?";
    if (!byType.has(key)) byType.set(key, []);
    byType.get(key)!.push(l.value);
  }
  const order = ["rpm", "rpd", "tpm", "tpd"];
  return [...byType.entries()]
    .map(([type, values]) => ({ type, min: Math.min(...values), max: Math.max(...values) }))
    .sort((a, b) => {
      const ia = order.indexOf(a.type);
      const ib = order.indexOf(b.type);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.type.localeCompare(b.type);
    });
}

/**
 * Compact worst-case limit text for the widget/footer: "rpm 25 · rpd 500 over 11 routers".
 * Albert returns ONE limits[] entry per router (11 routers today), so printing every entry
 * produced a 278-char line repeating rpm/rpd 11 times — only the binding (minimum) value matters.
 */
function worstLimitText(limits: AccountInfo["limits"], routerCount: number): string | undefined {
  const ranges = limitRanges(limits);
  if (ranges.length === 0) return undefined;
  const body = ranges.map((r) => `${r.type} ${r.min}`).join(" · ");
  return routerCount > 1 ? `${body} (worst of ${routerCount} routers)` : body;
}

function countRouters(limits: AccountInfo["limits"]): number {
  const ids = new Set<string>();
  for (const l of limits ?? []) {
    if (typeof l.routerId === "number") ids.add(String(l.routerId));
  }
  return ids.size;
}

class AlbertHttpError extends Error {
  status?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Small utilities
// ─────────────────────────────────────────────────────────────────────────────
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanBaseUrl(): string {
  const raw = (env.ALBERT_BASE_URL ?? DEFAULT_BASE_URL).trim();
  const base = raw || DEFAULT_BASE_URL;
  return base.replace(/\/+$/, "");
}

function nowStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Token formatting kept IDENTICAL to pi's own `formatTokenCount` (dist/cli/list-models.js):
 * base 1000, suffixes K/M. 262144 → "262.1K", 131072 → "131.1K", 32768 → "32.8K".
 * Coherence rule: every number /ALBERT_connector prints must read the same as `pi --list-models`.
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
 *
 * Albert reports NO output limit, so the OUT value is the derived cap — the report file marks it
 * `[derived]`; here it is left plain to keep the /model row readable.
 */
function modelSpecs(model: ProbeModel): string[] {
  return [
    `${kText(model.contextWindow)} in / ${kText(model.maxTokens)} out`,
    model.input?.includes("image") ? "vision" : "",
  ].filter(Boolean);
}

/** The `name` written to models.json: distinct alias, then the specs. */
function displayModelName(id: string, name: string | undefined, specs: string[] = []): string {
  return [piDistinctName(id, name), ...specs].filter(Boolean).join(" · ");
}

/**
 * Picker row, deliberately shaped like pi's /model row (`<id>  (<name>)`) so the two lists are
 * read the same way, then extended with the limits /model does not show.
 */
function pickLabel(model: ProbeModel): string {
  const nameNote = model.name && model.name !== model.id ? `  (${model.name})` : "";
  const vision = model.input?.includes("image") ? " · vision" : "";
  return `${model.id}${nameNote}  (${kText(model.contextWindow)} in / ${kText(model.maxTokens)} out${vision})`;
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

function toNonNegativeNumber(value: unknown): number | null {
  if (typeof value === "number") {
    if (Number.isFinite(value) && value >= 0) return value;
    return null;
  }
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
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
 * Albert's model list carries no output-token limit. Emit a safe cap derived from the
 * real context window (never more than a quarter of it, never more than 32k, never < 1k).
 */
function derivedMaxTokens(contextWindow: number): number {
  return Math.max(1024, Math.min(DEFAULT_MAX_TOKENS, Math.floor(contextWindow / 4)));
}

function isChatCapable(type: unknown): boolean {
  if (typeof type !== "string" || !type.trim()) return true; // unknown type → keep (fail-open)
  return CHAT_MODEL_TYPES.includes(type.trim().toLowerCase());
}

function normalizeType(type: unknown): string | undefined {
  return typeof type === "string" && type.trim() ? type.trim().toLowerCase() : undefined;
}

/** Albert sends `created` as a UNIX epoch NUMBER → render it as a UTC date. */
function formatEpochDate(value: unknown): string | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const d = new Date(n * 1000);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP probe
// ─────────────────────────────────────────────────────────────────────────────
async function httpGetJson(url: string, apiKey: string | undefined, timeoutMs: number): Promise<unknown> {
  const fetchFn = (globalThis as { fetch?: unknown }).fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("Node fetch is not available in this runtime.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await (fetchFn as (url: string, init: any) => Promise<any>)(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });

    if (!res.ok) {
      const err = new Error(`Albert API request failed with HTTP ${res.status}`) as AlbertHttpError;
      err.status = res.status;
      throw err;
    }

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Albert response from ${url} was not valid JSON.`);
    }
  } catch (e) {
    if (e instanceof AlbertHttpError) throw e;

    const maybeStatus = (e as any)?.status ?? (e as any)?.cause?.status;
    if (typeof maybeStatus === "number") {
      const err = new Error(`Albert API request failed with HTTP ${maybeStatus}`) as AlbertHttpError;
      err.status = maybeStatus;
      throw err;
    }

    if ((e as Error).name === "AbortError") {
      throw new Error(`Albert request to ${url} timed out after ${timeoutMs / 1000} s.`);
    }

    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchModels(baseUrl: string, apiKey: string | undefined): Promise<unknown> {
  return httpGetJson(`${baseUrl}/models`, apiKey, FETCH_TIMEOUT_MS);
}

/** Best-effort key/account inspection. Returns undefined on any problem — never throws. */
async function fetchAccountInfo(baseUrl: string, apiKey: string): Promise<AccountInfo | undefined> {
  try {
    const resp = await httpGetJson(`${baseUrl}/me`, apiKey, 8_000);
    if (!isRecord(resp)) return undefined;

    const limits = Array.isArray(resp.limits)
      ? resp.limits
          .filter(isRecord)
          .map((l) => ({
            type: String(l.type ?? ""),
            value: typeof l.value === "number" ? l.value : null,
            routerId: typeof l.router_id === "number" ? l.router_id : undefined,
          }))
          .filter((l) => l.type)
      : [];

    return {
      email: typeof resp.email === "string" ? resp.email : undefined,
      organizationId: typeof resp.organization_id === "number" ? resp.organization_id : undefined,
      permissions: Array.isArray(resp.permissions) ? resp.permissions.filter((p): p is string => typeof p === "string") : [],
      limits,
    };
  } catch {
    return undefined;
  }
}

function extractModels(response: unknown): ProbeModel[] {
  let list: unknown[] | undefined;

  if (Array.isArray(response)) {
    list = response;
  } else if (isRecord(response)) {
    if (Array.isArray(response.data)) list = response.data as unknown[];
    else if (Array.isArray(response.models)) list = response.models as unknown[];
  }

  if (!list || list.length === 0) {
    throw new Error("Albert /v1/models returned no usable model list.");
  }

  const all: ProbeModel[] = [];
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) continue;

    const type = normalizeType(entry.type);
    const contextWindow = extractLimit(entry, CTX_NAMES, DEFAULT_CONTEXT_WINDOW);
    const reportedMaxOut = extractLimit(entry, OUT_NAMES, 0);
    const aliases = Array.isArray(entry.aliases)
      ? entry.aliases.filter((a): a is string => typeof a === "string" && a.trim() !== "")
      : [];
    const costs = isRecord(entry.costs) ? entry.costs : undefined;

    all.push({
      id: entry.id,
      // Albert has no display-name field; its first alias is the closest human label.
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name : aliases[0],
      type,
      contextWindow,
      maxTokens: reportedMaxOut > 0 ? reportedMaxOut : derivedMaxTokens(contextWindow),
      maxTokensDerived: reportedMaxOut <= 0,
      input: type === "image-text-to-text" ? ["text", "image"] : undefined,
      costInput: costs ? toNonNegativeNumber(costs.prompt_tokens) ?? undefined : undefined,
      costOutput: costs ? toNonNegativeNumber(costs.completion_tokens) ?? undefined : undefined,
      aliases,
      ownedBy: typeof entry.owned_by === "string" && entry.owned_by.trim() ? entry.owned_by.trim() : undefined,
      created: formatEpochDate(entry.created),
    });
  }

  if (all.length === 0) {
    throw new Error("Albert /v1/models response contained no model entries with a valid id.");
  }

  // Keep only models that can actually serve /v1/chat/completions.
  const chatCapable = all.filter((m) => isChatCapable(m.type));
  if (chatCapable.length > 0) return chatCapable;

  // Fail-open: a future enum value must not brick the connector.
  return all;
}

// ─────────────────────────────────────────────────────────────────────────────
// Model report file (non-secret, rewritten on every run)
// ─────────────────────────────────────────────────────────────────────────────
const REPORT_PATH = join(EXT_DIR, "albert_models_report.txt");

function buildReport(
  models: ProbeModel[],
  baseUrl: string,
  stamp: string,
  account: AccountInfo | undefined,
  accountError: string | undefined
): string {
  const lines: string[] = [];
  lines.push("=== Albert API (DINUM/Etalab) available models — generated by /ALBERT_connector ===");
  lines.push(`Generated : ${stamp}`);
  lines.push(`Base URL  : ${baseUrl}`);
  lines.push(`Models    : ${models.length} (chat-capable only: ${CHAT_MODEL_TYPES.join(", ")})`);
  lines.push("");
  lines.push("Field legend (source of each value):");
  lines.push("  contextWindow : Albert's max_context_length (max INPUT tokens), reported by the API");
  lines.push("  maxTokens     : max OUTPUT tokens. Albert reports NO output limit, so this is");
  lines.push("                  DERIVED = max(1024, min(32768, contextWindow / 4)) — marked [derived].");
  lines.push("  vision        : DERIVED from type == image-text-to-text (Albert has no vision flag)");
  lines.push("  costs         : costs.prompt_tokens / costs.completion_tokens, per MILLION tokens");
  lines.push("  aliases       : every alias the API lists (the first one is used as the display name)");
  lines.push("  created       : model creation date (UTC) from the `created` epoch");
  lines.push("Token counts use pi's own units (base 1000, K/M) so they match `pi --list-models`:");
  lines.push("131072 prints as 131.1K there and here. '?' = the API did not advertise a value.");
  lines.push("This file never contains the API key.");
  lines.push("");
  models.forEach((m, i) => {
    lines.push(`${i + 1}) ${m.id}`);
    lines.push(`   name          : ${m.name ?? m.id}`);
    lines.push(`   type          : ${m.type ?? "?"}`);
    lines.push(`   contextWindow : ${m.contextWindow} tokens (${kText(m.contextWindow)})`);
    lines.push(
      `   maxTokens     : ${m.maxTokens} tokens (${kText(m.maxTokens)})${m.maxTokensDerived ? "  [derived]" : ""}`
    );
    lines.push(`   vision        : ${m.input?.includes("image") ? "yes" : "no (derived from type)"}`);
    lines.push(`   costs /M tok  : input ${m.costInput ?? "?"} · output ${m.costOutput ?? "?"}`);
    lines.push(`   created       : ${m.created ?? "?"}`);
    lines.push(`   owned_by      : ${m.ownedBy ?? "?"}`);
    lines.push(`   aliases       : ${m.aliases && m.aliases.length > 0 ? m.aliases.join(", ") : "-"}`);
    lines.push("");
  });

  lines.push("ACCOUNT (GET /v1/me — best effort, never required)");
  if (account) {
    lines.push(`   email         : ${account.email ?? "?"}`);
    lines.push(`   organisation  : ${account.organizationId ?? "?"}`);
    lines.push(`   permissions   : ${account.permissions && account.permissions.length > 0 ? account.permissions.join(", ") : "(none)"}`);
    const routers = countRouters(account.limits);
    const ranges = limitRanges(account.limits);
    if (ranges.length > 0) {
      lines.push(`   rate limits   : ${routers} router(s); per router, min–max:`);
      for (const r of ranges) {
        lines.push(`                   ${r.type.padEnd(4)} ${r.min}${r.min === r.max ? "" : ` – ${r.max}`}`);
      }
      lines.push("                   (a request is bounded by the router it lands on: assume the MIN)");
    } else {
      lines.push("   rate limits   : not advertised");
    }
  } else {
    lines.push(`   unavailable   : ${accountError ?? "GET /v1/me returned nothing usable"}`);
  }
  lines.push("");
  lines.push("NOT exposed by the Albert API (no endpoint reports them):");
  lines.push("  - max output tokens per model (hence the derived maxTokens above)");
  lines.push("  - a vision / image-input capability flag (only the model `type` is served)");
  lines.push("  - quantization, GPU type, latency, benchmark scores");
  lines.push("  - docs: https://guides.ia.numerique.gouv.fr/albert-api");
  return lines.join("\n");
}

function writeReport(
  models: ProbeModel[],
  baseUrl: string,
  account: AccountInfo | undefined,
  accountError: string | undefined
): string | null {
  try {
    writeFileSync(REPORT_PATH, buildReport(models, baseUrl, nowStamp(), account, accountError), "utf8");
    return REPORT_PATH;
  } catch {
    return null; // non-fatal: the report is an extra artifact, never blocks the connector
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Config paths / local secret
// ─────────────────────────────────────────────────────────────────────────────
function resolvePiAgentDir(): string {
  if (env.OBSERVATION_ONLY_DIR?.trim()) return env.OBSERVATION_ONLY_DIR.trim();
  if (env.PI_CODING_AGENT_DIR?.trim()) return env.PI_CODING_AGENT_DIR.trim();
  if (env.USERPROFILE?.trim()) return join(env.USERPROFILE.trim(), ".pi", "agent");
  if (env.HOME?.trim()) return join(env.HOME.trim(), ".pi", "agent");
  throw new Error(
    "Cannot resolve pi agent dir: OBSERVATION_ONLY_DIR, PI_CODING_AGENT_DIR, USERPROFILE and HOME are all unset."
  );
}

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
    const modelsPath = join(resolvePiAgentDir(), "models.json");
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

// ─────────────────────────────────────────────────────────────────────────────
// Config writer
// ─────────────────────────────────────────────────────────────────────────────
function toModelEntry(m: ProbeModel): AlbertModelEntry {
  const entry: AlbertModelEntry = {
    id: m.id,
    name: displayModelName(m.id, m.name, modelSpecs(m)),
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  };

  if (m.input?.includes("image")) entry.input = ["text", "image"];

  // Albert reports costs per MILLION tokens (same unit as pi's cost fields).
  const ci = m.costInput ?? 0;
  const co = m.costOutput ?? 0;
  if (ci > 0 || co > 0) {
    entry.cost = { input: ci, output: co, cacheRead: 0, cacheWrite: 0 };
  }

  return entry;
}

function writeAlbertConfig(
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

  const newModels: AlbertModelEntry[] = models.map(toModelEntry);

  const selected = newModels.find((m) => m.id === selectedId);
  if (!selected) {
    throw new Error(`Selected model '${selectedId}' is not in the probed model list.`);
  }

  // Merge: any other provider (notably "alan") is preserved byte-for-byte.
  const previousAlbert = modelsJson.providers?.[PROVIDER_ID];
  const albert: AlbertProvider = isRecord(previousAlbert) ? { ...(previousAlbert as AlbertProvider) } : {};
  for (const key of ["baseUrl", "api", "apiKey", "models"]) {
    delete albert[key];
  }
  Object.assign(albert, {
    baseUrl,
    api: "openai-completions",
    apiKey,
    models: newModels,
  });

  modelsJson.providers = {
    ...(modelsJson.providers ?? {}),
    [PROVIDER_ID]: albert,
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

  // Post-write verification
  try {
    const modelsAfter = readJson<ModelsJson>(modelsPath, {});
    const settingsAfter = readJson<SettingsJson>(settingsPath, {});
    const albertAfter = modelsAfter.providers?.[PROVIDER_ID];

    const ok =
      isRecord(albertAfter) &&
      albertAfter.baseUrl === baseUrl &&
      albertAfter.api === "openai-completions" &&
      Array.isArray(albertAfter.models) &&
      albertAfter.models.some((m: any) => m.id === selectedId) &&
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

/** Reads the model id currently configured for the albert provider (or the global default). */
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
    const albert = modelsJson.providers?.[PROVIDER_ID];
    if (!isRecord(albert) || !Array.isArray(albert.models)) return [];
    return (albert.models as any[])
      .filter((m) => isRecord(m) && typeof m.id === "string")
      .map((m) => m.id as string);
  } catch {
    return [];
  }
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
      const lines = [theme.fg("accent", theme.bold("Select Albert API model"))];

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
      "Self-contained Albert API (DINUM/Etalab, https://albert.api.etalab.gouv.fr) <> pi connector " +
      "implemented entirely in TypeScript. It probes {baseUrl}/models directly, keeps only chat-capable " +
      "models, shows a model picker below the prompt, then writes providers.albert into " +
      "~/.pi/agent/models.json (providers.alan is left untouched) and defaultProvider/defaultModel into " +
      "~/.pi/agent/settings.json (with .bak_yyyyMMdd_HHmmss backups), and hot-applies the selected " +
      "model to the running session when possible. On every run it rewrites albert_models_report.txt " +
      "(next to this extension) with the full model list and main properties — context window, max output " +
      "tokens, vision, costs, aliases — plus the /me account and worst-case rate limits; the report never " +
      "contains the API key. If no key is supplied, it reads ALBERT_API_KEY, then " +
      "api_config.json next to this extension, then the existing providers.albert.apiKey in models.json. " +
      "Keys supplied as an argument or entered interactively are saved to api_config.json. " +
      "Get a key at https://albert.playground.etalab.gouv.fr (page API Keys).",
    getArgumentCompletions: () => [],
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      if (parts.length > 1 || (parts.length === 1 && parts[0].startsWith("-"))) {
        throw new Error(`no arguments accepted — /${COMMAND_NAME} [<apiKey>]`);
      }

      const argKey = parts.length === 1 ? parts[0] : undefined;
      const envKey = env.ALBERT_API_KEY?.trim() || undefined;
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

      let models: ProbeModel[] | undefined;

      try {
        models = await doProbe(apiKey);
      } catch (e) {
        const status = (e as AlbertHttpError).status;
        const authRejected = status === 401 || status === 403;
        const shouldAsk = ctx.hasUI && authRejected && (!apiKey || keySource !== "arg");

        if (shouldAsk) {
          const prompt = apiKey
            ? "The stored Albert API key was rejected. Enter a new key (sk-…):"
            : "Albert API key (sk-…, from https://albert.playground.etalab.gouv.fr → API Keys)";
          const key = await ctx.ui.input(prompt, "");
          if (!key) {
            ctx.ui.notify(`/${COMMAND_NAME}: no API key provided — nothing written`, "warning");
            return;
          }
          apiKey = key.trim();
          keySource = "prompt";
          try {
            models = await doProbe(apiKey);
          } catch (e2) {
            throw new Error(`Albert API request failed after entering key: ${(e2 as Error).message}`);
          }
        } else if (authRejected) {
          if (!apiKey) {
            throw new Error(`API key required — paste it as the only argument: /${COMMAND_NAME} <apiKey>`);
          }
          if (status === 403) {
            throw new Error(
              "Albert API returned HTTP 403 — the account attached to this key has expired; contact Albert API support."
            );
          }
          throw new Error("Albert API returned HTTP 401 — check the API key (keys expire after at most 1 year).");
        } else {
          throw e;
        }
      }

      // If the probe succeeded without a key, we still need one to make the provider usable in pi.
      if (!apiKey) {
        if (ctx.hasUI) {
          const key = await ctx.ui.input(
            "Albert API key (sk-…, from https://albert.playground.etalab.gouv.fr → API Keys)",
            ""
          );
          if (!key) {
            ctx.ui.notify(`/${COMMAND_NAME}: no API key provided — nothing written`, "warning");
            return;
          }
          apiKey = key.trim();
          keySource = "prompt";
          try {
            models = await doProbe(apiKey);
          } catch (e2) {
            throw new Error(`Albert API request failed after entering key: ${(e2 as Error).message}`);
          }
        } else {
          throw new Error(`API key required — paste it as the only argument: /${COMMAND_NAME} <apiKey>`);
        }
      }

      if (!models) {
        throw new Error("No models were retrieved from Albert API.");
      }

      // Persist explicitly provided keys so the next run does not need the key again.
      if ((keySource === "arg" || keySource === "prompt") && apiKey) {
        saveStoredApiKey(apiKey);
      }

      if (models.length === 0) {
        throw new Error("Albert /v1/models returned no chat-capable models.");
      }

      // Best-effort account info for the footer line + the report (never blocks the write).
      const account = await fetchAccountInfo(baseUrl, apiKey);

      // Write the non-secret model report (list + main properties) on every run.
      const reportPath = writeReport(models, baseUrl, account, undefined);

      const agentDir = resolvePiAgentDir();

      // Start the picker on the model that is currently wired for albert, when there is one.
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
          const reportNote = reportPath ? ` — model report saved: ${reportPath}` : "";
          ctx.ui.notify(`/${COMMAND_NAME}: cancelled — nothing written${reportNote}`, "warning");
          return;
        }
      } else {
        modelIndex = startIndex;
      }

      const selected = models[modelIndex];
      if (!selected) {
        throw new Error(`Selected model index ${modelIndex} is not in the probed model list.`);
      }

      writeAlbertConfig(agentDir, baseUrl, apiKey, models, selected.id);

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

      const reportNote = reportPath ? ` — report: ${reportPath}` : " — report: not saved";
      const resultLine = applied
        ? `[${WIDGET_KEY}] Albert API active: ${selected.id} — no restart needed${reportNote}`
        : `[${WIDGET_KEY}] Albert API config written: ${selected.id} — open /model to select${reportNote}`;

      const infoParts: string[] = [];
      if (account?.email) infoParts.push(account.email);
      const limitText = worstLimitText(account?.limits, countRouters(account?.limits));
      if (limitText) infoParts.push(limitText);
      const infoLine = infoParts.length > 0 ? `[${WIDGET_KEY}] key: ${infoParts.join(" · ")}` : undefined;

      const lines = infoLine ? [resultLine, infoLine] : [resultLine];

      if (ctx.hasUI) {
        ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "belowEditor" });
      } else {
        console.log(lines.join("\n"));
      }
    },
  });
}
