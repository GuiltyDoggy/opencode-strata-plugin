# opencode-strata-metrics

An OpenCode v2 TUI plugin. The plugin shows live metrics from a local Strata inference server inside the sidebar:

- context usage: tokens of the current session vs the model context window
- decode speed: output tok/s
- prefill speed: prompt-processing tok/s
- VRAM: used vs total, plus GPU util, temp, power
- RAM: used vs total

Strata is a llama.cpp-derived server with its own HTTP layer. The plugin reads `GET /metrics`, which Strata exposes as JSON. Basalt (a Strata fork) shares the same surface.

## Requirements

- OpenCode v2.2 or newer (verified on v2.5.1)
- Strata at a reachable base URL; the default is `http://127.0.0.1:8080`

## Install (local directory)

Copy or symlink this folder into the global plugin directory:

```sh
mkdir -p ~/.config/opencode/plugins
ln -sfn "/path/to/Strata Plugin" ~/.config/opencode/plugins/strata-metrics
```

OpenCode discovers the directory and loads `src/tui.tsx`. No build step exists.

## Config

The plugin finds the server in this order:

1. Plugin options `server` and `apiKey`, if set
2. A provider whose id or name contains "strata"; the plugin copies that provider's `baseURL` and `apiKey`
3. `http://127.0.0.1:8080` without authentication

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

The default slot is `sidebar.content`. The sidebar shows only above 120 terminal columns.

## Metrics source

One poll every 2 s; one request in flight; 5 s timeout; backoff to 10 s on errors:

- `live.state` → phase line (idle | reading | generating)
- `live.tok_s` → decode rate
- `live.prefill_tok_s_mean` → prefill rate
- `hardware.gpu_mem_used` / `hardware.gpu_mem_total` → VRAM bar
- `hardware.gpu_util`, `gpu_temp`, `gpu_power` → GPU line
- `hardware.ram_used` / `hardware.ram_total` → RAM bar
- `engine.max_context` → context-window denominator

Tokens for the context bar come from OpenCode session data. When Strata carries no data for a metric, the plugin shows `-`.

## Troubleshooting

- No block: resize above 120 columns; check `~/.local/share/opencode/log/opencode.log` for "plugin operation failed" lines.
- `n/a`: the server did not answer; the plugin backs off and recovers alone.
- Wrong server: set the plugin option `server`.

## License

MIT
