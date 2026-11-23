# ALBERT_connector — `/ALBERT_connector`

Sibling of `/ALAN_connector`, for a **different service**: the interministerial French State
**Albert API** (DINUM / Etalab). The ALAN connector is **not** imported, read or modified by this
extension; the two share nothing but the same config-merge/backup pattern.

| | value |
|---|---|
| Command | `/ALBERT_connector [<apiKey>]` |
| Origin | `https://albert.api.etalab.gouv.fr` |
| OpenAI base URL written to pi | `https://albert.api.etalab.gouv.fr/v1` |
| docs | https://guides.ia.numerique.gouv.fr/albert-api |
| keys | https://albert.playground.etalab.gouv.fr → **API Keys** → *Create key* |
| provider id | `albert` (ALAN stays `alan`) |
| local secret | `api_config.json` **in this folder** (created on first interactive/argument key) |
| report (non-secret) | `albert_models_report.txt` **in this folder**, rewritten on every run |
| env overrides | `ALBERT_API_KEY`, `ALBERT_BASE_URL` |

## What it does

1. `GET {baseUrl}/models` with `Authorization: Bearer <key>` (20 s timeout).
2. Keeps only **chat-capable** models: `type` = `text-generation` or `image-text-to-text`
   (embeddings, rerank, ASR and OCR models are dropped; unknown/new types fail open).
3. Writes `albert_models_report.txt` — the full chat-capable list with every advertised property
   (context window, output cap + `[derived]` flag, vision, costs, aliases, created, owned_by) plus
   the `/me` account and worst-case rate limits. Written BEFORE the picker, so it exists even if
   you cancel; a write failure is non-fatal. It never contains the API key.
4. TUI picker (10 visible rows, `↑/↓`, `Enter`, `Esc` = nothing written), pre-positioned on the
   model already wired for `albert`. Headless → first model.
5. Writes `providers.albert` into `~/.pi/agent/models.json` **merging** — `providers.alan`,
   `providers.alan-ragcap` and every other key stay byte-for-byte.
6. Sets `defaultProvider`/`defaultModel` in `~/.pi/agent/settings.json` (all other keys preserved).
7. `.bak_yyyyMMdd_HHmmss` backups of both files before writing, post-write verification, automatic
   restore on failure.
8. Hot-applies the model to the running session (`registry.refresh()` → `pi.setModel`).
9. Best-effort `GET {baseUrl}/me` → footer line: key owner's e-mail + **worst-case** rpm/rpd/tpm/tpd
   (Albert returns one `limits[]` entry per router — 11 routers today — so only the binding minimum
   is printed, never the raw 278-char repetition).

Output (under the editor, never in the message area):

```
[ALBERT_connector] Albert API active: <id> — no restart needed — report: <path>\albert_models_report.txt
[ALBERT_connector] key: <email> · rpm 10 · rpd 500 · tpm 128000 · tpd 1280000 (worst of 11 routers)
```

## Verified Albert API surface (probed 2026-11-09)

- `GET /health` → `200 {"status":"ok"}` — no auth.
- `GET /v1/models` → `200 {object:"list", data:[Model]}` — Bearer required; `401` bad/expired key,
  `403` account expired.
- `Model` = `{object, id, type, aliases[], created, owned_by, max_context_length, costs
  {prompt_tokens, completion_tokens}}`. **`max_context_length` is the real context field**
  (`131072`–`262144` on today's chat models); there is **no** output-token field.
- `GET /v1/models/{model}` exists (unlike Alan's curated gateway).
- `GET /v1/me` → `{id, email, organization_id, permissions[], limits[{router_id,type,value}]}`
  with `type ∈ tpm|tpd|rpm|rpd`.
- `POST /v1/chat/completions` (streaming, tools), plus `/v1/embeddings`, `/v1/rerank`, `/v1/ocr`,
  `/v1/audio/transcriptions`, `/v1/collections`, `/v1/documents`, `/v1/search`, `/v1/keys`.
- Keys are `sk-…`, **max 1-year expiry**, shown once; all keys of a user share per-user quotas.
- OpenAPI: `https://albert.api.etalab.gouv.fr/openapi.json` (v0.9.2).

## Per-model values written

| field | source |
|---|---|
| `id` | `Model.id` (sent verbatim to the API) |
| `name` | **the only text pi's `/model` renders besides the id** — `"<distinct alias> · <IN> in / <OUT> out[ · vision]"`. `aliases[0]`/`openweight-*` is kept only when it has words the id does not (local replica of pi's `getDistinctModelName()`). /model shows no context, no output limit and no vision flag and has no setting for them, so the specs must ride in `name` (`model-selector.js` line 275: `→ ✓ <id> (<name>) [provider] · default`). Side benefit: `/model 32.8K` or `/model vision` filters. Status bar unaffected — it prints `model.id`. |
| `contextWindow` | `max_context_length`, else 131072 |
| `maxTokens` | no API field → `min(32768, max(1024, ctx/4))` (the report flags this `[derived]`) |
| `input` | `["text","image"]` only for `type: image-text-to-text` |
| `cost` | mapped from `costs.prompt_tokens` / `completion_tokens` (both already per **million**
  tokens, pi's unit) — **omitted entirely when both are 0**, which is the normal case today |

Not derivable from `/v1/models`, so not written: `reasoning: true` (Albert thinking models expect
`chat_template_kwargs.enable_thinking`), and `input:["text","image"]` for multimodal
`text-generation` models (e.g. gemma-4-31b-it, ministral-3-8b, lightonocr-2-1b). Add those by hand
in `models.json` if needed.

## Rollback

The connector has no `--restore` flag. Copy the newest backup pair back, or just re-run
`/ALAN_connector` to make ALAN the default provider again (`providers.albert` can then be deleted
by hand):

```powershell
$dir = Join-Path $env:USERPROFILE ".pi\agent"
Copy-Item "$dir\models.json.bak_<newest>"   "$dir\models.json"   -Force
Copy-Item "$dir\settings.json.bak_<newest>" "$dir\settings.json" -Force
```

Note: both connectors write `.bak_yyyyMMdd_HHmmss` into the same folder; pick the pair by content
(`models.json.bak_*` containing `"albert"` vs not).

## Display coherence with pi's own model views

Both connectors follow two rules so their output reads like pi's:

- **Units** = pi's `formatTokenCount` (base **1000**, `K`/`M`): 262144 → `262.1K`, 1048576 → `1.0M`,
  8192 → `8.2K`. Identical to the `context` / `max-out` columns of `pi --list-models`.
  (Earlier builds used base 1024 → `256k`, which disagreed with pi's `262.1K` for the same value.)
- **Picker row** = `"<id>  (<name>)  (<IN> in / <OUT> out · vision)"` — the leading `<id>  (<name>)`
  is shaped exactly like a `/model` row; the parenthesised limits are the extra info `/model`
  does not show. `pi --list-models` is the authoritative limits view (also shows `thinking`).
- **`name` carries the specs** (`"<alias> · <IN> in / <OUT> out[ · vision]"`) because pi's `/model`
  renders `<id> (<name>) [provider]` and nothing else — that is the only way output size and vision
  can appear in the selector, and it makes them searchable. The alias is kept only when it adds
  words the id lacks (same rule as pi's `getDistinctModelName`), so the id is never echoed.
  The vision marker is **`vision`** (no `?`) here — and only Alan needs the doubt: Albert's marker is
  `type === "image-text-to-text"`, which also sets `input: ["text","image"]`, so it is a real claim
  pi honours (`pi --list-models` → `images = yes`); no model qualifies today. Alan prints `vision?`
  because its gateway advertises the flag for every entry while `input` is left unwired.

## Regression test

A self-contained harness (mock Albert API + fake pi runtime, sandbox `PI_CODING_AGENT_DIR`) was
used to validate 41 assertions: filtering, `max_context_length`/costs mapping, alan merge,
settings merge, backups, hot-apply path, argument rejection, missing-key error, key re-prompt,
picker cancel. Re-create it under a temp folder if the connector is changed.
