# model-failover

Automatic backup model cycle for pi.

The extension reads the error class of a failed model. It switches the session to a backup
model. It then probes the failed model out of the harness until that model answers again.

## Behavior

1. The extension reads each finished turn. If the active model returns an error, the
   extension classifies the error text.
2. For the `failover` action, the session switches to the backup model from `config.json`.
   The pi default model stays the same.
3. The extension removes the failed answer from the context. It sends the turn again on the
   backup model.

## Probe cycle

4. While the backup model is active, the extension sends one small probe request to the
   failed model.
5. The probe is a direct HTTP POST with 1 output token. It uses no pi turn and no tool.
6. The first probe starts after `probe.firstDelayMs`. Later probes repeat every
   `probe.intervalMs`.
7. When the probe returns HTTP 2xx, pi switches back to the primary model.

## Footer line

During a failover cycle, the footer shows this line:

```
⟳ failover (albert) DeepSeek-V4-Flash => (alan) DeepSeek-V4.1-Flash once available · limit · next probe 14:32 (#3)
```

The right side of the footer shows the model that answers now, for example
`(albert) deepseek-v4-flash-0731`.

When the primary model answers again, the footer shows `✓ model-failover restored …` for 8
seconds.

## Error classes

| Class | Examples | Default action |
|---|---|---|
| `overflow` | `ContextWindowExceededError`, `input is too long` | `notify` (pi compacts the context) |
| `no_response` | empty error text, `empty response` | `failover` |
| `auth` | `401`, `403`, `invalid api key`, `expired` | `failover` |
| `inactive` | `Model not found`, `404`, `is not active` | `failover` |
| `limit` | `quota`, `insufficient_quota`, `usage limit reached` | `failover` |
| `rate_limit` | `429`, `rate limit`, `at capacity`, `overloaded` | `failover` |
| `server` | `500`, `503`, `server error`, `unavailable` | `failover` |
| `network` | `fetch failed`, `Connection error.`, `timeout`, `ECONNREFUSED` | `failover` |
| `unknown` | no pattern match | `notify` |

The extension applies the first match in this order: overflow, no_response, auth, inactive,
limit, rate_limit, server, network, unknown.

## Commands

| Command | Effect |
|---|---|
| `/failover` | Show the status: active model, backup model, pending cycle, counters |
| `/failover probe` | Probe the primary model now |
| `/failover restore` | Probe now and switch back when the probe is OK |
| `/failover cancel` | Drop the current cycle and stay on the active model |
| `/failover simulate <class>` | Run the full cycle as if the active model failed with `<class>`. The model really switches. |
| `/failover log [n]` | Show the last n log lines (default 5) |
| `/failover off` / `/failover on` | Disable or enable the extension for this session |

## Configuration

The extension reads `config.json` in this folder. A missing key keeps the default value.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Start enabled |
| `primaryProviders` | `["alan"]` | A model error in these providers starts a failover |
| `fallbacks` | `[{provider: "albert", model: "deepseek-v4-flash-0731"}]` | Backup models, in order. A `null` model means the first chat model of the provider. |
| `labels` | `{...}` | Short names for the footer, keyed `provider/model` |
| `probe.intervalMs` | `600000` (10 min) | Delay between two probes |
| `probe.firstDelayMs` | `60000` (60 s) | Delay before the first probe |
| `probe.timeoutMs` | `20000` | Probe timeout |
| `probe.maxTokens` | `1` | Output tokens of the probe |
| `probe.prompt` | `"ping"` | Probe prompt |
| `actions` | see above | Action for each error class: `failover`, `notify`, or `ignore` |
| `autoContinue` | `true` | Send the failed turn again on the backup model |
| `maxFailoversPerSession` | `5` | Stop the cycle after this count |

## Evaluation procedure

1. Run `/failover status`. Check the active model, the backup model, and the counters.
2. Run `/failover simulate limit`.
   Result: the session model becomes the backup model. The footer shows the failover line.
3. Run `/failover probe`.
   Result: one probe request goes to the primary model. If the probe is OK, the session
   switches back and the footer shows the restored notice.

## Check the log and the timer

4. Read `failover_log.jsonl` in this folder. Each line holds one event: `turn_error`,
   `failover`, `probe`, `restored`, `cancelled`, `notify`.
5. To test the timer, set `probe.firstDelayMs` to `1500` and wait. The extension probes
   without a command and without an event.

## Notes

- A manual model change cancels a current cycle.
- A good answer from the primary model cancels a current cycle.
- The probe needs `api: "openai-completions"`.

## Limits

- For other APIs the extension reports `probe unsupported` and keeps the backup model. Use
  `/failover restore` by hand.
- The log holds no API key and no prompt content.
- The extension does not write `models.json` or `settings.json`.
- Apply a change with `/reload`. The folder `extensions/model-failover/index.ts` is
  auto-discovered.
