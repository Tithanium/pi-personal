/**
 * model-failover — automatic error → backup-model cycle for pi.
 *
 * WHAT IT DOES
 *  1. Watches every finished turn. When the assistant message of the ACTIVE model ends with
 *     an error (`stopReason: "error"`, empty response included), the error text is classified
 *     (limit, rate limit, inactive model, auth, server, network, overflow, no response,
 *     unknown) and the configured action runs: `failover`, `notify`, or `ignore`.
 *  2. On `failover`, the session switches to the backup model (default: the ALBERT default
 *     model) with `pi.setModel()` — session only, the configured default is NOT rewritten.
 *     The failed turn is removed from the context and re-issued once on the backup model
 *     (boundary `continue: true`), so the answer still reaches the user.
 *  3. While the backup is active, the failed primary model is probed OUT OF HARNESS: one
 *     direct HTTP POST (`max_tokens: 1`, prompt "ping") to the provider endpoint, no pi agent
 *     turn, no tools, no session entry. First probe after `probe.firstDelayMs`, then every
 *     `probe.intervalMs` (default 10 min). When the probe returns 2xx, pi switches back to
 *     the primary model automatically.
 *  4. The footer shows the waiting state while the failover is active, e.g.
 *       ⟳ failover (albert) DeepSeek-V4-Flash => (alan) DeepSeek-V4.1-Flash once available · limit · next probe 14:32 (#3)
 *     The right-hand side of the footer keeps showing the physical model that is active
 *     (`(albert) deepseek-v4-flash-0731`).
 *  5. Every classification, switch, probe and restore is appended to `failover_log.jsonl`
 *     (next to this file, no key, no prompt content) so the error cycle can be evaluated.
 *
 * COMMANDS
 *   /failover                    status (pending cycle, config, counters)
 *   /failover status             same
 *   /failover probe              probe the primary model now
 *   /failover restore            probe now, switch back immediately when it answers
 *   /failover cancel             drop the pending cycle (stay on the current model)
 *   /failover simulate <class>   run the whole cycle as if the active model failed with
 *                                <class> (limit|rate_limit|inactive|auth|server|network|
 *                                no_response|overflow|unknown). It REALLY switches the model.
 *   /failover log [n]            last n log lines (default 5)
 *   /failover off | on           disable / enable for this session
 *
 * USER INTENT WINS: any manual model change during a pending cycle cancels the cycle, and a
 * successful answer from the primary model itself cancels it too.
 *
 * Config: `config.json` next to this file (created on demand, merged over the defaults below).
 * Apply: `/reload` (auto-discovered folder: extensions/model-failover/index.ts).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EXT_DIR = fileURLToPath(new URL(".", import.meta.url));
const CONFIG_PATH = join(EXT_DIR, "config.json");
const LOG_PATH = join(EXT_DIR, "failover_log.jsonl");
const STATUS_KEY = "model-failover";
const ENTRY_TYPE = "model-failover";
const RESTORE_NOTICE_MS = 8000;

type ErrorClass =
  | "limit"
  | "rate_limit"
  | "inactive"
  | "auth"
  | "server"
  | "network"
  | "overflow"
  | "no_response"
  | "unknown";
type Action = "failover" | "notify" | "ignore";

interface FallbackSpec {
  provider: string;
  /** null/absent = first chat model declared for that provider */
  model?: string | null;
}

interface FailoverConfig {
  enabled: boolean;
  /** Providers that are failover sources (default: the "gricad" service = alan) */
  primaryProviders: string[];
  fallbacks: FallbackSpec[];
  /** Optional display labels, keyed "provider/model" */
  labels: Record<string, string>;
  probe: {
    intervalMs: number;
    firstDelayMs: number;
    timeoutMs: number;
    maxTokens: number;
    prompt: string;
  };
  actions: Record<ErrorClass, Action>;
  autoContinue: boolean;
  maxFailoversPerSession: number;
}

const DEFAULT_CONFIG: FailoverConfig = {
  enabled: true,
  primaryProviders: ["alan"],
  fallbacks: [{ provider: "albert", model: "deepseek-v4-flash-0731" }],
  labels: {
    "alan/DeepSeek-V4.1-Flash": "DeepSeek-V4.1-Flash",
    "albert/deepseek-v4-flash-0731": "DeepSeek-V4-Flash",
  },
  probe: {
    intervalMs: 10 * 60 * 1000,
    firstDelayMs: 60 * 1000,
    timeoutMs: 20000,
    maxTokens: 1,
    prompt: "ping",
  },
  actions: {
    limit: "failover",
    rate_limit: "failover",
    inactive: "failover",
    auth: "failover",
    server: "failover",
    network: "failover",
    no_response: "failover",
    overflow: "notify",
    unknown: "notify",
  },
  autoContinue: true,
  maxFailoversPerSession: 5,
};

/**
 * Classification rules, evaluated in order (first match wins). `overflow` comes first
 * because a context-window error also contains the word "limit": pi recovers those with
 * compaction, a smaller backup model is never the answer.
 */
const RULES: Array<{ cls: ErrorClass; re: RegExp }> = [
  {
    cls: "overflow",
    re: /contextwindow|context.?window|context.?length|maximum context|too many tokens|prompt is too long|reduce the length|is_recoverable_length|input is too long/i,
  },
  { cls: "no_response", re: /^\s*$|empty response|no response|produced no output|returned no content|no content/i },
  {
    cls: "auth",
    re: /\b401\b|\b403\b|unauthor|forbidden|invalid.?api.?key|api key|token (?:is )?(?:expired|invalid)|credentials/i,
  },
  {
    cls: "inactive",
    re: /\b404\b|not found|not_found|does not exist|no such model|is not active|inactive|decommission|deprecated|model.{0,20}(?:unavailable|not available)/i,
  },
  {
    cls: "limit",
    re: /quota|insufficient_quota|out of budget|billing|usage limit|limit reached|reached (?:the|your) limit|exceeded your|daily limit|monthly limit|budget|GoUsageLimitError|FreeUsageLimitError/i,
  },
  {
    cls: "rate_limit",
    re: /rate.?limit|\b429\b|too many requests|at capacity|overloaded|server_busy|servers are currently busy|high demand|capacity/i,
  },
  {
    cls: "server",
    re: /\b5[0-9][0-9]\b|server.?error|internal.?error|bad gateway|gateway time|service.{0,20}unavailable|unavailable|upstream|provider returned|stream (?:ended|interrupted|closed)/i,
  },
  {
    cls: "network",
    re: /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|connection|network|other side closed|timed? out|getaddrinfo|unable to (?:connect|reach)|no route|could not connect|refused/i,
  },
];

/** Representative error text per class, used by `/failover simulate <class>`. */
const SIMULATED_TEXT: Record<ErrorClass, string> = {
  limit: "insufficient_quota: usage limit reached for this account",
  rate_limit: "429 Too Many Requests: rate limit exceeded",
  inactive: '{"detail":"Model not found"}',
  auth: "401 Unauthorized: invalid api key",
  server: "503 Service Unavailable",
  network: "fetch failed",
  overflow: "ContextWindowExceeded: input is too long for this context window",
  no_response: "empty response (no response body)",
  unknown: "the request could not be completed for an unexpected reason",
};

export function classifyError(errorText: string): ErrorClass {
  const text = String(errorText ?? "");
  for (const rule of RULES) if (rule.re.test(text)) return rule.cls;
  return "unknown";
}

interface ProbeTarget {
  url: string;
  modelId: string;
  headers: Record<string, string>;
}

interface ProbeResult {
  ok: boolean;
  status: number;
  detail: string;
  ms: number;
}

interface Pending {
  primaryModel: any;
  backupModel: any;
  probe: ProbeTarget | undefined;
  probeNote: string;
  reason: ErrorClass;
  errorText: string;
  startedAt: number;
  probes: number;
  nextAt: number;
  lastProbe?: { at: number; ok: boolean; status: number; detail: string };
  restoreAfterSettle: boolean;
}

function clip(text: unknown, max = 400): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** "10 min" / "90 s" — used in notifications and the footer/status text. */
function fmtEvery(ms: number): string {
  if (ms >= 60000) return `${Math.round(ms / 60000)} min`;
  return `${Math.max(1, Math.round(ms / 1000))} s`;
}

function loadConfig(): FailoverConfig {
  const cfg: FailoverConfig = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  try {
    if (!existsSync(CONFIG_PATH)) return cfg;
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
    if (typeof raw !== "object" || !raw) return cfg;
    for (const key of Object.keys(cfg) as Array<keyof FailoverConfig>) {
      const v = raw[key as string];
      if (v === undefined || v === null) continue;
      if (key === "probe") Object.assign(cfg.probe, v);
      else if (key === "actions") Object.assign(cfg.actions, v);
      else if (key === "labels") Object.assign(cfg.labels, v);
      else (cfg as any)[key] = v;
    }
  } catch (error) {
    // A broken config must never break pi startup.
    console.error(`[model-failover] config.json ignored: ${String(error)}`);
  }
  return cfg;
}

export default function modelFailover(pi: ExtensionAPI) {
  const cfg = loadConfig();
  let enabled = cfg.enabled;
  let ctx: ExtensionContext | undefined;
  let pending: Pending | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let streaming = false;
  let selfSwitch = false;
  let failoversThisSession = 0;

  const logEvent = (kind: string, payload: Record<string, unknown> = {}) => {
    try {
      appendFileSync(LOG_PATH, `${JSON.stringify({ ts: new Date().toISOString(), kind, ...payload })}\n`, "utf8");
    } catch {
      /* logging is best effort */
    }
  };

  const setStatus = (text: string | undefined) => {
    try {
      ctx?.ui.setStatus(STATUS_KEY, text);
    } catch {
      /* non-interactive mode */
    }
  };

  const notify = (message: string, type: "info" | "warning" | "error" = "info") => {
    try {
      ctx?.ui.notify(message, type);
    } catch {
      /* non-interactive mode */
    }
    logEvent("notify", { type, message: clip(message) });
  };

  const label = (model: any): string => {
    if (!model) return "?";
    return cfg.labels[`${model.provider}/${model.id}`] ?? model.id;
  };
  const tag = (model: any): string => (model ? `(${model.provider}) ${label(model)}` : "?");

  const modelsEqual = (a: any, b: any): boolean =>
    !!a && !!b && a.provider === b.provider && a.id === b.id;

  const registryModels = (): any[] => {
    try {
      return ctx?.modelRegistry.getAll() ?? [];
    } catch {
      return [];
    }
  };

  const defaultModelOf = (provider: string): any | undefined =>
    registryModels().find((m) => m.provider === provider && (m.type === undefined || m.type === "chat"));

  const resolveFallbacks = (failedModel: any): any[] => {
    const out: any[] = [];
    for (const spec of cfg.fallbacks) {
      if (!spec?.provider) continue;
      const model = spec.model
        ? ctx?.modelRegistry.find(spec.provider, spec.model)
        : defaultModelOf(spec.provider);
      if (!model) continue;
      if (modelsEqual(model, failedModel)) continue;
      let hasAuth = true;
      try {
        hasAuth = ctx?.modelRegistry.hasConfiguredAuth(model) !== false;
      } catch {
        hasAuth = false;
      }
      if (!hasAuth) continue;
      out.push(model);
    }
    return out;
  };

  const applyModel = async (model: any): Promise<boolean> => {
    selfSwitch = true;
    try {
      const ok = await pi.setModel(model);
      return ok !== false;
    } catch (error) {
      logEvent("set_model_error", { model: `${model?.provider}/${model?.id}`, error: clip(error) });
      return false;
    } finally {
      selfSwitch = false;
    }
  };

  /** Build the out-of-harness probe request for one model (baseUrl + auth resolved once). */
  const buildProbeTarget = async (model: any): Promise<{ target?: ProbeTarget; note: string }> => {
    if (model?.api !== "openai-completions") {
      return { note: `probe unsupported for api ${String(model?.api)}` };
    }
    try {
      const auth: any = await ctx?.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth || auth.ok === false) return { note: `no auth: ${clip(auth?.error ?? "unknown", 80)}` };
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const [k, v] of Object.entries(auth.headers ?? {})) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
      if (auth.apiKey) headers.authorization = `Bearer ${auth.apiKey}`;
      const baseUrl = String(auth.baseUrl ?? model.baseUrl ?? "").replace(/\/+$/, "");
      if (!baseUrl) return { note: "no baseUrl" };
      return { target: { url: `${baseUrl}/chat/completions`, modelId: model.id, headers }, note: "" };
    } catch (error) {
      return { note: `auth lookup failed: ${clip(error, 80)}` };
    }
  };

  /** One tiny request, out of the harness: 1 output token, no tools, no session entry. */
  const probeModel = async (target: ProbeTarget): Promise<ProbeResult> => {
    const started = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), cfg.probe.timeoutMs);
    try {
      const res = await fetch(target.url, {
        method: "POST",
        headers: target.headers,
        body: JSON.stringify({
          model: target.modelId,
          messages: [{ role: "user", content: cfg.probe.prompt }],
          max_tokens: cfg.probe.maxTokens,
          stream: false,
        }),
        signal: controller.signal,
      });
      const text = await res.text();
      let detail = "";
      let bodyError = false;
      try {
        const body: any = JSON.parse(text);
        bodyError = !!body?.error;
        detail = clip(body?.error?.message ?? body?.detail ?? body?.message ?? "", 160);
      } catch {
        detail = clip(text, 160);
      }
      const ok = res.status >= 200 && res.status < 300 && !bodyError;
      return { ok, status: res.status, detail: detail || (ok ? "ok" : "no detail"), ms: Date.now() - started };
    } catch (error: any) {
      const timedOut = error?.name === "AbortError";
      return {
        ok: false,
        status: 0,
        detail: timedOut ? `timeout after ${cfg.probe.timeoutMs} ms` : clip(`${error?.name ?? "error"}: ${error?.message ?? error}`, 160),
        ms: Date.now() - started,
      };
    } finally {
      clearTimeout(timeout);
    }
  };

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const clearNotice = () => {
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = null;
  };

  const updateStatus = (extra?: string) => {
    if (!pending) {
      setStatus(undefined);
      return;
    }
    const p = pending;
    const parts = [`⟳ failover ${tag(p.backupModel)} => ${tag(p.primaryModel)} once available`];
    parts.push(p.reason);
    if (p.probe) parts.push(`next probe ${hhmm(p.nextAt)} (#${p.probes + 1})`);
    if (p.lastProbe) {
      parts.push(`last ${p.lastProbe.ok ? "OK" : `fail${p.lastProbe.status ? ` ${p.lastProbe.status}` : ""}`}`);
    }
    if (p.probeNote) parts.push(p.probeNote);
    if (extra) parts.push(extra);
    setStatus(parts.join(" · "));
  };

  const showRestoreNotice = (model: any, reason: string) => {
    clearNotice();
    if (!pending) setStatus(`✓ model-failover restored ${tag(model)} (${reason})`);
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      if (!pending) setStatus(undefined);
    }, RESTORE_NOTICE_MS);
    (noticeTimer as any).unref?.();
  };

  const cancelPending = (reason: string) => {
    if (!pending) return;
    const p = pending;
    clearTimer();
    pending = null;
    setStatus(undefined);
    logEvent("cancelled", { target: `${p.primaryModel.provider}/${p.primaryModel.id}`, reason });
    pi.appendEntry(ENTRY_TYPE, {
      kind: "cancelled",
      target: `${p.primaryModel.provider}/${p.primaryModel.id}`,
      reason,
      at: new Date().toISOString(),
    });
  };

  const scheduleProbe = (delayMs: number) => {
    clearTimer();
    if (!pending) return;
    const delay = Math.max(1000, delayMs);
    pending.nextAt = Date.now() + delay;
    timer = setTimeout(() => {
      timer = null;
      void runProbe();
    }, delay);
    (timer as any).unref?.();
    updateStatus();
  };

  const restore = async (reason: string): Promise<boolean> => {
    if (!pending) return false;
    if (streaming) {
      pending.restoreAfterSettle = true;
      updateStatus("primary available, waiting for the current turn to finish");
      return false;
    }
    const p = pending;
    clearTimer();
    const ok = await applyModel(p.primaryModel);
    if (!ok) {
      notify(`[model-failover] cannot switch back to ${tag(p.primaryModel)}`, "error");
      scheduleProbe(cfg.probe.intervalMs);
      return false;
    }
    pending = null;
    logEvent("restored", { model: `${p.primaryModel.provider}/${p.primaryModel.id}`, reason });
    pi.appendEntry(ENTRY_TYPE, {
      kind: "restored",
      model: `${p.primaryModel.provider}/${p.primaryModel.id}`,
      reason,
      at: new Date().toISOString(),
    });
    showRestoreNotice(p.primaryModel, reason);
    notify(`[model-failover] ${tag(p.primaryModel)} is available again → switched back`, "info");
    return true;
  };

  const runProbe = async (): Promise<ProbeResult> => {
    if (!pending) return { ok: false, status: 0, detail: "no pending failover", ms: 0 };
    const p = pending;
    if (!p.probe) {
      logEvent("probe", { skipped: p.probeNote });
      scheduleProbe(cfg.probe.intervalMs);
      return { ok: false, status: 0, detail: p.probeNote, ms: 0 };
    }
    p.probes += 1;
    const result = await probeModel(p.probe);
    p.lastProbe = { at: Date.now(), ok: result.ok, status: result.status, detail: result.detail };
    logEvent("probe", {
      target: `${p.primaryModel.provider}/${p.primaryModel.id}`,
      attempt: p.probes,
      ok: result.ok,
      status: result.status,
      ms: result.ms,
      detail: clip(result.detail),
    });
    if (result.ok) await restore(`probe #${p.probes} ok`);
    else scheduleProbe(cfg.probe.intervalMs);
    return result;
  };

  const engage = async (
    failedModel: any,
    backupModel: any,
    reason: ErrorClass,
    errorText: string,
  ): Promise<boolean> => {
    if (!(await applyModel(backupModel))) {
      notify(`[model-failover] cannot switch to ${tag(backupModel)}`, "error");
      logEvent("failover_failed", { to: `${backupModel.provider}/${backupModel.id}` });
      return false;
    }
    failoversThisSession += 1;
    const probe = await buildProbeTarget(failedModel);
    pending = {
      primaryModel: failedModel,
      backupModel,
      probe: probe.target,
      probeNote: probe.note,
      reason,
      errorText: clip(errorText, 200),
      startedAt: Date.now(),
      probes: 0,
      nextAt: Date.now() + cfg.probe.firstDelayMs,
      restoreAfterSettle: false,
    };
    scheduleProbe(cfg.probe.firstDelayMs);
    logEvent("failover", {
      from: `${failedModel.provider}/${failedModel.id}`,
      to: `${backupModel.provider}/${backupModel.id}`,
      class: reason,
      error: clip(errorText),
      probeNote: probe.note || undefined,
    });
    pi.appendEntry(ENTRY_TYPE, {
      kind: "failover",
      from: `${failedModel.provider}/${failedModel.id}`,
      to: `${backupModel.provider}/${backupModel.id}`,
      class: reason,
      error: clip(errorText, 200),
      at: new Date().toISOString(),
    });
    notify(
      `[model-failover] ${tag(failedModel)} failed (${reason}) → ${tag(backupModel)}; probing every ${fmtEvery(
        cfg.probe.intervalMs,
      )}`,
      "warning",
    );
    return true;
  };

  /** Shared failure path (real turn_end and /failover simulate). */
  const handleFailure = async (options: {
    failedModel: any;
    errorText: string;
    entryId?: string;
    entries?: any[];
  }): Promise<{ entries?: any[]; continue?: boolean } | undefined> => {
    const { failedModel, errorText } = options;
    const reason = classifyError(errorText);
    const action = cfg.actions[reason] ?? "notify";
    logEvent("turn_error", {
      model: failedModel ? `${failedModel.provider}/${failedModel.id}` : "unknown",
      class: reason,
      action,
      error: clip(errorText),
    });
    if (action === "ignore") return;
    if (!enabled) {
      notify(`[model-failover] disabled — ${tag(failedModel)} failed (${reason}): ${clip(errorText, 140)}`, "warning");
      return;
    }
    if (!failedModel) {
      notify(`[model-failover] model error (${reason}) without model info: ${clip(errorText, 140)}`, "warning");
      return;
    }
    if (action === "notify") {
      notify(`[model-failover] ${tag(failedModel)} failed (${reason}): ${clip(errorText, 140)}`, "warning");
      return;
    }
    if (!cfg.primaryProviders.includes(failedModel.provider)) {
      const isBackup = pending && modelsEqual(failedModel, pending.backupModel);
      notify(
        isBackup
          ? `[model-failover] backup ${tag(failedModel)} failed too (${reason}) — no further fallback`
          : `[model-failover] ${tag(failedModel)} failed (${reason}) — not a failover source`,
        isBackup ? "error" : "warning",
      );
      return;
    }
    if (pending) {
      notify(
        `[model-failover] failover already pending (${tag(pending.primaryModel)} => probe every ${fmtEvery(
          cfg.probe.intervalMs,
        )})`,
        "warning",
      );
      return;
    }
    if (failoversThisSession >= cfg.maxFailoversPerSession) {
      notify(
        `[model-failover] ${failoversThisSession} failovers this session (max ${cfg.maxFailoversPerSession}) — staying on ${tag(
          failedModel,
        )}`,
        "error",
      );
      return;
    }
    const [backupModel] = resolveFallbacks(failedModel);
    if (!backupModel) {
      notify(`[model-failover] no usable backup model configured for ${tag(failedModel)}`, "error");
      return;
    }
    if (!(await engage(failedModel, backupModel, reason, errorText))) return;
    if (!cfg.autoContinue || !options.entryId) return;
    // Drop the failed assistant message and re-issue the turn once on the backup model.
    return {
      entries: [
        ...(options.entries ?? []),
        { type: "context_edit", targetId: options.entryId, replacement: null },
      ],
      continue: true,
    };
  };

  // ── events ────────────────────────────────────────────────────────────────────────────
  pi.on("session_start", async (_event, context) => {
    ctx = context;
    streaming = false;
    failoversThisSession = 0;
    if (pending && !modelsEqual(context.model, pending.backupModel)) cancelPending("session changed");
    else if (pending) updateStatus();
  });

  pi.on("agent_start", async (_event, context) => {
    ctx = context;
    streaming = true;
  });

  pi.on("agent_settled", async (_event, context) => {
    ctx = context;
    streaming = false;
    if (pending?.restoreAfterSettle) {
      pending.restoreAfterSettle = false;
      void restore("probe ok, after the turn");
    }
  });

  pi.on("turn_end", async (event, context) => {
    ctx = context;
    const message: any = event.message;
    if (event.outcome === "completed") {
      // The primary answered by itself (or the user switched back): the cycle is over.
      if (pending && message && modelsEqual(message, pending.primaryModel)) {
        if (pending.probes > 0) void restore("primary answered again");
        else cancelPending("primary answered again");
      }
      return;
    }
    if (event.outcome !== "error" || !message || message.role !== "assistant") return;
    let failedModel: any;
    try {
      failedModel = context.modelRegistry.find(message.provider, message.model);
    } catch {
      failedModel = undefined;
    }
    if (!failedModel) failedModel = context.model && context.model.provider === message.provider ? context.model : undefined;
    return handleFailure({
      failedModel,
      errorText: String(message.errorMessage ?? ""),
      entryId: event.messageEntryId,
      entries: event.entries,
    });
  });

  pi.on("model_select", async (event) => {
    if (selfSwitch || !pending) return;
    if (modelsEqual(event.model, pending.backupModel)) return;
    cancelPending(`model changed to ${event.model?.provider}/${event.model?.id}`);
  });

  pi.on("session_shutdown", async () => {
    clearTimer();
    clearNotice();
    pending = null;
    setStatus(undefined);
  });

  // ── command ───────────────────────────────────────────────────────────────────────────
  pi.registerCommand("failover", {
    description:
      "Error → backup model cycle: status | probe | restore | cancel | simulate <class> | log [n] | on | off",
    handler: async (args, context) => {
      ctx = context;
      const parts = String(args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();

      const statusLines = (): string => {
        const active = context.model ? tag(context.model) : "none";
        const lines = [
          `[model-failover] ${enabled ? "enabled" : "disabled"} · active ${active}`,
          `sources: ${cfg.primaryProviders.join(", ")} · backup: ${cfg.fallbacks
            .map((f) => `${f.provider}/${f.model ?? "(first chat model)"}`)
            .join(", ")}`,
        ];
        if (pending) {
          const p = pending;
          lines.push(
            `PENDING ${tag(p.backupModel)} => ${tag(p.primaryModel)} once available · ${p.reason} · probe #${p.probes + 1} at ${hhmm(
              p.nextAt,
            )}${p.lastProbe ? ` · last ${p.lastProbe.ok ? "OK" : `fail ${p.lastProbe.status}`}` : ""}${
              p.probeNote ? ` · ${p.probeNote}` : ""
            }`,
          );
        } else {
          lines.push(`no pending cycle · failovers this session: ${failoversThisSession}`);
        }
        lines.push(
          `probe: every ${fmtEvery(cfg.probe.intervalMs)}, first after ${Math.round(
            cfg.probe.firstDelayMs / 1000,
          )}s, ${cfg.probe.maxTokens} output token · auto-continue ${cfg.autoContinue ? "on" : "off"}`,
        );
        return lines.join("\n");
      };

      if (sub === "status") {
        context.ui.notify(statusLines(), "info");
        return;
      }

      if (sub === "on" || sub === "off") {
        enabled = sub === "on";
        context.ui.notify(`[model-failover] ${enabled ? "enabled" : "disabled"} for this session`, "info");
        logEvent("toggle", { enabled });
        return;
      }

      if (sub === "probe") {
        if (!pending) throw new Error("no pending failover to probe");
        const result = await runProbe();
        context.ui.notify(
          `[model-failover] probe ${result.ok ? "OK" : `FAILED${result.status ? ` (HTTP ${result.status})` : ""}`} · ${
            result.ms
          } ms · ${clip(result.detail, 120)}`,
          result.ok ? "info" : "warning",
        );
        return;
      }

      if (sub === "restore") {
        if (!pending) throw new Error("no pending failover to restore");
        const result = await runProbe();
        if (!result.ok) {
          const target = pending ? tag(pending.primaryModel) : "primary";
          context.ui.notify(
            `[model-failover] ${target} still unavailable (${result.status || "no HTTP status"}): ${clip(result.detail, 120)}`,
            "warning",
          );
        }
        return;
      }

      if (sub === "cancel") {
        if (!pending) throw new Error("no pending failover to cancel");
        cancelPending("cancelled by /failover cancel");
        context.ui.notify("[model-failover] pending cycle cancelled — staying on the current model", "info");
        return;
      }

      if (sub === "simulate") {
        const reason = (parts[1] ?? "limit").toLowerCase() as ErrorClass;
        if (!RULES.some((r) => r.cls === reason) && reason !== "unknown") {
          throw new Error(`unknown class "${reason}" — use one of: limit, rate_limit, inactive, auth, server, network, no_response, overflow, unknown`);
        }
        const active = context.model;
        if (!active) throw new Error("no active model");
        if (!cfg.primaryProviders.includes(active.provider)) {
          throw new Error(`active model ${tag(active)} is not a failover source (${cfg.primaryProviders.join(", ")})`);
        }
        const action = cfg.actions[reason] ?? "notify";
        context.ui.notify(
          `[model-failover] simulating a "${reason}" error on ${tag(active)} (action: ${action}) — the model really switches`,
          "warning",
        );
        await handleFailure({
          failedModel: active,
          errorText: `[simulated ${reason}] ${SIMULATED_TEXT[reason]}`,
        });
        return;
      }

      if (sub === "log") {
        const n = Math.max(1, Math.min(50, Number(parts[1] ?? 5) || 5));
        let lines: string[] = [];
        try {
          lines = readFileSync(LOG_PATH, "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-n);
        } catch {
          throw new Error(`no log yet at ${LOG_PATH}`);
        }
        context.ui.notify(`[model-failover] last ${lines.length} event(s):\n${lines.map((l) => clip(l, 220)).join("\n")}`, "info");
        return;
      }

      throw new Error(`unknown subcommand "${sub}" — status | probe | restore | cancel | simulate <class> | log [n] | on | off`);
    },
  });
}
