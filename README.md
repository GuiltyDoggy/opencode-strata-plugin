# opencode-strata-metrics

An OpenCode v2 TUI plugin. The plugin polls a local Strata inference server and shows live metrics in the sidebar:

- context: tokens in use (prompt plus the answer so far) vs the model context window, with a bar
- decode: output tok/s; the live rate while generating, else the rolling mean
- prefill: prompt-processing tok/s; the rolling mean stays on at idle
- reuse: share of the prompt served from KV cache; live or lifetime
- moe: share of expert weights resident in VRAM
- hit: share of the newest finished request's expert lookups served from the VRAM cache, plus the PCIe-read share when reported; hidden when the engine reports no expert-cache counters
- draft: speculative draft acceptance (accepted vs offered), lifetime
- gpu: load, temperature, power
- vram: used vs total, with a bar
- cpu: load percentage; hidden when the engine reports none
- ram: used vs total, with a bar
- phase: engine state and queue length

Strata is a llama.cpp-derived server with its own HTTP layer. The plugin reads `GET /metrics` for every row, the context bar included; it reads `GET /slots` only as a context fallback. Basalt shares both surfaces.

## Requirements

- OpenCode v2.2 or newer (verified on v2.5.1)
- Strata at a reachable base URL; the default is `http://127.0.0.1:8080`
- `GET /slots` is an optional fallback. A 404 there disables only the fallback; the context bar stays on while `/metrics` carries the token fields.

## Install (local directory)

Copy or symlink this folder into the global plugin directory:

```sh
mkdir -p ~/.config/opencode/plugins
ln -sfn "/path/to/Strata Plugin" ~/.config/opencode/plugins/strata-metrics
```

OpenCode discovers the directory and loads `src/tui.tsx`. No build step exists.

## Config

The plugin finds the server and the key in this order:

1. Plugin options `server` and `apiKey`, if set
2. A provider whose id or name contains "strata"; the plugin copies that provider's `baseURL` and `apiKey`
3. A provider in `~/.config/opencode/opencode.json(c)` matched by a "strata" id; same copy
4. Exactly one provider in the config file: its `apiKey`, with the default base URL
5. `http://127.0.0.1:8080` without authentication

Set options in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/Strata Plugin",
      "options": {
        "server": "http://127.0.0.1:8080",
        "apiKey": "your-key",
        "slot": "sidebar",       // or "footer" for prompt.footer
        "title": "Strata"
      }
    }
  ]
}
```

The default slot is `sidebar.content`. `slot: "footer"` renders into `prompt.footer`. `title` names the block (default "Strata"). `fallback` defaults to enabled; set `"fallback": false` to skip the `http://127.0.0.1:8080` fallback when no provider or option resolves. The sidebar shows only above 120 terminal columns.

Requests go over `node:http` with one Bearer key; a global `fetch` fallback covers a host without `node:http`. Every read carries a timeout (5 s for the `/metrics` poll, 2 s for the `/slots` fallback), an 8 MB response cap, and fails loudly on a non-2xx status (a redirect is an error, never a parse).

## Metrics source

One poll every 2 s; one request in flight; 5 s timeout; backoff to 10 s on errors. At a healthy rate the plugin normally makes one `/metrics` request per 2 s; `/slots` is read only when the metrics snapshot cannot answer the context, at most once per 4 s. `/metrics` fields map to rows:

- `live.state`, `live.queued` → phase row
- `live.tok_s`, `live.tok_s_mean` → decode row; the last seen mean stays on at idle
- `live.prefill_tok_s_mean` → prefill row; the last seen mean stays on at idle
- `live.reused` / `live.prompt_total` → reuse row, per request
- `totals.reused` / `totals.prompt_tokens` → reuse row, lifetime
- `engine.vram_experts + engine.host_experts` (q4-lite) or `engine.expert_slots` / `engine.experts` (main engine) → moe row
- `totals.drafts_offered` / `totals.drafts_accepted`, `engine.drafting` → draft row
- `hardware.gpu_mem_used` / `hardware.gpu_mem_total` → vram bar
- `hardware.gpu_util`, `hardware.gpu_temp`, `hardware.gpu_power` → gpu row
- `hardware.ram_used` / `hardware.ram_total` → ram bar
- `hardware.cpu` → cpu row
- `engine.max_context` → context-window denominator
- `live.prompt_tokens` / `live.reused` / `live.prompt_read` / `live.generated` and `requests[0].prompt_tokens` / `output_tokens` → context bar
- `requests[0].hit_rate` / `pcie_share` → hit row

The moe, draft and hit rows stay hidden when the snapshot has no fitting fields. A missing metric shows `-`.

## Context bar

The used count mirrors the Strata monitor's own gauge: while a request runs, its prompt plus what has been read and answered so far (the `live.*` fields); at idle, the last finished request's prompt plus its answer (`requests[0]`). It is computed from the same 2 s `/metrics` poll as everything else, so the bar tracks the monitor with no second request — including the answer tokens. A prompt-only source (such as `/slots`' `n_prompt_tokens`) reads a few thousand tokens below the monitor after each response, because it leaves the answer out. When the metrics snapshot cannot answer (no live token fields, no finished request yet, or the engine restarted since the last one), the plugin falls back to `GET /slots` (`n_prompt_tokens`), at most one read per 4 s, triggered by a metrics poll or a 5 s timer. The row shows `12% 32.6k/262k`. The context bar turns yellow at 70% and red at 90%; the vram bar uses the same thresholds.

## Colors

The plugin reads theme tokens on each render. The title uses the theme text color and bold. Rows share one muted tone: the theme's own muted token when present, else text blended toward the background. Warn and crit rows keep the theme warning or error colors. Colors pass as hex strings; an unknown token drops the color prop and keeps the default.

## Diagnostics

`/tmp/strata-metrics-debug.log` records setup, poll failures with a masked key tag, context token changes (with their source: metrics or slot), `/slots` failures (deduped to one line per distinct error), and render errors. A render error is logged in full once; repeats are logged only as a count. The file is created owner-only (`0600`) and rotates to a single `.1` generation at 1 MiB. The OpenCode log misses plugin console output, so start there.

A poll failure does not clear the last read. The sidebar holds the previous data with a `stale Xs` note for the 10 s grace window, then switches to `n/a` with the failure count and the reason. Logs never contain the full key.

## Troubleshooting

- No block: resize above 120 columns; check the debug log for a setup line; check the provider id for "strata".
- `n/a`: the server stayed down past the 10 s grace window; the plugin backs off and recovers alone.
- `stale Xs` on a row: the server blips; values resume on the next good poll.
- No context bar: neither the `/metrics` token fields nor `GET /slots` can answer; a `/slots` 404 alone only disables the fallback.
- Wrong server: set the plugin option `server`.

## License

MIT
