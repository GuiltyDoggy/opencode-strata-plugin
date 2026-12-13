/**
 * TUI part of the Strata metrics plugin.
 *
 * Renders a block into the OpenCode v2 `sidebar.content` slot with live
 * metrics polled from a local Strata server (a llama.cpp-derived inference
 * server with its own HTTP layer):
 *
 *   - context usage   (tokens of the active session vs the model context window)
 *   - decode speed    (tok/s, from metrics.live.tok_s while generating)
 *   - prefill speed    (tok/s, from metrics.live.prefill_tok_s_mean while reading)
 *   - VRAM            (gpu_mem_used / gpu_mem_total, plus util/temp/power)
 *   - RAM             (ram_used / ram_total)
 *
 * The server is authenticated with the Bearer key of the OpenCode provider
 * record, when one is configured. Discovery order:
 *   1. provider id/name containing "strata" -> its baseURL/options.apiKey
 *   2. a `server`/`apiKey` plugin option
 *   3. http://127.0.0.1:8080 with no authentication
 */
import { Plugin } from "@opencode/plugin/tui"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Metrics = {
  engine?: {
    model?: string
    max_context?: number
    version?: string
  }
  live?: {
    state?: "idle" | "reading" | "generating" | "unloaded" | string
    queued?: number
    tok_s?: number | null
    tok_s_mean?: number | null
    prefill_tok_s_mean?: number | null
  }
  hardware?: {
    gpu_util?: number | null
    gpu_mem_used?: number | null
    gpu_mem_total?: number | null
    gpu_temp?: number | null
    gpu_power?: number | null
    gpu_power_limit?: number | null
    cpu?: number | null
    ram_used?: number | null
    ram_total?: number | null
  }
  totals?: {
    requests?: number
    prompt_tokens?: number
    output_tokens?: number
  }
  time?: number
}

type Snapshot = {
  metrics?: Metrics
  /** ms timestamp of the last successful poll */
  at?: number
  /** consecutive failed polls (0 while healthy) */
  failures: number
  /** short reason for the current failure streak, for display */
  error?: string
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 2_000
const POLL_BACKOFF_MS = 10_000
const POLL_TIMEOUT_MS = 5_000
const BAR_WIDTH = 12
const WARN_RATIO = 0.7
const CRIT_RATIO = 0.9
const SIDEBAR_WIDTH = 42
const FALLBACK_BASE_URL = "http://127.0.0.1:8080"

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/** Compact number: 1234 -> "1.2k", 12345678 -> "12.3M" */
function compact(n: number | null | undefined, digits = 1): string {
  if (n == null || !Number.isFinite(n)) return "-"
  const abs = Math.abs(n)
  if (abs >= 1e9) return (n / 1e9).toFixed(digits) + "G"
  if (abs >= 1e6) return (n / 1e6).toFixed(digits) + "M"
  if (abs >= 1e3) return (n / 1e3).toFixed(digits) + "k"
  if (abs >= 10) return Math.round(n).toString()
  if (abs >= 1) return n.toFixed(1)
  return n.toFixed(2)
}

function bytesToGiB(bytes: number | null | undefined): number | null {
  if (bytes == null || !Number.isFinite(bytes)) return null
  return bytes / (1024 * 1024 * 1024)
}

/** 5.4/8.1: "2.4 GiB" */
function memoryBar(used: number | null | undefined, total: number | null | undefined): Bar | null {
  const u = bytesToGiB(used)
  const t = bytesToGiB(total)
  if (u == null || t == null || t <= 0) return null
  return makeBar(u, t, `${u.toFixed(1)}/${t.toFixed(0)} GiB`)
}

type Bar = {
  ratio: number
  /** filled characters, not including the brackets */
  bar: string
  text: string
}

function makeBar(value: number, max: number, text: string): Bar {
  const ratio = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0
  const filled = Math.round(ratio * BAR_WIDTH)
  const bar = "█".repeat(filled) + "░".repeat(Math.max(0, BAR_WIDTH - filled))
  return { ratio, bar, text }
}

/** "123.4 tok/s", one decimal; rates near zero print as "0.0 tok/s" */
function rate(n: number | null | undefined): string | null {
  if (n == null || !Number.isFinite(n)) return null
  return `${n < 10 ? n.toFixed(1) : Math.round(n).toString()} tok/s`
}

function clampPercent(ratio: number | null | undefined): string | null {
  if (ratio == null || !Number.isFinite(ratio)) return null
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`
}

// ---------------------------------------------------------------------------
// Server discovery
// ---------------------------------------------------------------------------

type Endpoint = { baseUrl: string; apiKey?: string }

function trimV1(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "")
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = trimV1(raw.trim())
  return trimmed || FALLBACK_BASE_URL
}

export type DiscoveryResult = { endpoint: Endpoint; source: string }

/**
 * Find the Strata base URL and optional API key.
 *
 * `providers` is the resolved provider info list from the plugin context
 * (shape-tolerant: fields are read defensively so provider schema changes
 * between OpenCode releases degrade to a warning, not a crash).
 */
export async function discoverServer(
  providers: readonly any[] | undefined,
  options: Record<string, any> | undefined,
): Promise<DiscoveryResult | null> {
  // 1. explicit plugin options always win
  const optServer = options && typeof options.server === "string" ? options.server : undefined
  if (optServer) {
    return {
      endpoint: { baseUrl: normalizeBaseUrl(optServer), apiKey: optKey(options) },
      source: "option",
    }
  }

  // 2. a provider whose id or name contains "strata"
  const match = (providers ?? []).find(
    (p: any) => /strata/i.test(`${p?.id ?? ""} ${p?.name ?? ""}`),
  )
  const opt = match?.options ?? match?.config?.options
  const base = opt?.baseURL ?? opt?.base_url
  if (base) {
    const key = opt?.apiKey ?? opt?.api_key ?? (typeof opt?.apiKey === "object" ? opt.apiKey?.key : undefined)
    if (typeof key === "string" && key) {
      return { endpoint: { baseUrl: normalizeBaseUrl(base), apiKey: key }, source: "provider" }
    }
    return { endpoint: { baseUrl: normalizeBaseUrl(base) }, source: "provider" }
  }

  // 3. localhost fallback
  if (options && (options.fallback === undefined || options.fallback !== false)) {
    return { endpoint: { baseUrl: FALLBACK_BASE_URL }, source: "fallback" }
  }
  return null
}

function optKey(options: Record<string, any> | undefined): string | undefined {
  const key = options?.apiKey
  return typeof key === "string" && key ? key : undefined
}

// ---------------------------------------------------------------------------
// API probing
// ---------------------------------------------------------------------------

async function getJson(url: string, apiKey: string | undefined, timeoutMs: number, signal?: AbortSignal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onOuterAbort = () => controller.abort()
  signal?.addEventListener("abort", onOuterAbort)
  try {
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const res = await fetch(url, { headers, signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`)
    return (await res.json()) as any
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onOuterAbort)
  }
}

export type ServerKind = "strata" | "basalt" | "llama" | "unknown"

/** Identify the server via /health: Strata reports service:"strata", Basalt "basalt". */
export async function probeServer(endpoint: Endpoint): Promise<ServerKind> {
  try {
    const health = await getJson(`${endpoint.baseUrl}/health`, endpoint.apiKey, 1_500)
    const service = health?.service ?? health?.status?.service
    if (service === "strata") return "strata"
    if (service === "basalt") return "basalt"
    return "unknown"
  } catch {
    return "unknown"
  }
}

// ---------------------------------------------------------------------------
// Poller
// ---------------------------------------------------------------------------
// note: the old per-poll /health probe (server kind) is gone. each probe was
// a second request per cycle; /metrics alone now proves the server is alive.

export type PollState = {
  snapshot: Snapshot
  kind: ServerKind
  /** true while the current session messages count as the context source */
  contextSource: "session" | "engine"
}

export function createPoller(
  endpoint: Endpoint,
  opts: {
    intervalMs?: number
    backoffMs?: number
    timeoutMs?: number
    /** called after every state change with the latest PollState */
    onUpdate: (state: PollState) => void
    /** called on clean teardown */
    onDispose?: () => void
  },
): { dispose: () => void } {
  const intervalMs = opts.intervalMs ?? POLL_INTERVAL_MS
  const backoffMs = opts.backoffMs ?? POLL_BACKOFF_MS
  const timeoutMs = opts.timeoutMs ?? POLL_TIMEOUT_MS
  const state: PollState = { snapshot: { failures: 0 }, kind: "unknown", contextSource: "engine" }
  const url = `${endpoint.baseUrl}/metrics`

  let stopped = false
  let failures = 0
  let lastError: string | undefined
  let inFlight = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const setState = (mutate: () => void) => {
    mutate()
    if (!stopped) opts.onUpdate({ ...state, snapshot: { ...state.snapshot } })
  }

  async function pollOnce(): Promise<void> {
    if (inFlight || stopped) return
    inFlight = true
    try {
      const metrics = (await getJson(url, endpoint.apiKey, timeoutMs)) as Metrics
      failures = 0
      lastError = undefined
      setState(() => {
        state.snapshot = { metrics, at: Date.now(), failures: 0 }
      })
      schedule(intervalMs)
    } catch (err) {
      failures += 1
      lastError = err instanceof Error ? err.message : String(err)
      console.log(
        `[strata.metrics] poll failed (${failures}): ${err && typeof err === "object" && "name" in err ? (err as any).name : "Error"}: ${lastError}`,
      )
      setState(() => {
        state.snapshot = {
          ...state.snapshot,
          metrics: undefined,
          failures,
          error: lastError,
        }
      })
      schedule(Math.min(backoffMs, intervalMs * failures))
    } finally {
      inFlight = false
    }
  }

  function schedule(delay: number): void {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => void pollOnce(), delay)
  }

  schedule(intervalMs)
  return {
    dispose: () => {
      stopped = true
      if (timer) clearTimeout(timer)
      opts.onDispose?.()
    },
  }
}

// ---------------------------------------------------------------------------
// Session context tokens
// ---------------------------------------------------------------------------

/** Best-effort token count for the current session's context usage. */
export function sessionContextTokens(state: any, sessionID: string | undefined): number | null {
  if (!sessionID) return null
  try {
    const messages =
      (state?.session?.messages?.(sessionID) as readonly any[] | undefined) ??
      (state?.session?.message?.list?.(sessionID) as readonly any[] | undefined)
    if (!messages || messages.length === 0) return null
    // Prefer the token usage OpenCode reports per message; the largest value
    // seen is the largest context the conversation has reached.
    let best: number | null = null
    for (const m of messages) {
      const info = (m as any)?.info ?? m
      const usage = info?.tokens ?? info?.usage ?? null
      const candidates = [
        usage?.input ?? usage?.promptTokens,
        usage?.input != null ? (usage?.input ?? 0) + (usage?.output ?? 0) : undefined,
        usage?.total,
      ]
      for (const c of candidates) {
        if (typeof c === "number" && Number.isFinite(c) && (best == null || c > best)) best = c
      }
    }
    return best
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

type Row = { label: string; value: string; ratio?: number; note?: string; warn?: boolean; crit?: boolean }

/** Theme colors, tolerant of every known token shape:
 *  - v1 flat: theme.textMuted (hex string or RGBA object)
 *  - v2 nested: theme.text.base
 * Resolves to a color value or undefined. Renders omit an undefined fg
 * prop entirely: passing fg=undefined crashes opentui's color parser. */
function themeColors(context: any) {
  const t = context?.theme
  const cur = t?.current ?? t
  const resolve = (name: string): any => {
    const v = cur?.[name]
    if (v == null) return undefined
    if (typeof v === "string") return v
    if (typeof v === "object") return "base" in v ? (v as any).base : v
    return undefined
  }
  return {
    text: resolve("text"),
    muted: resolve("textMuted"),
    warning: resolve("warning"),
    error: resolve("error"),
  }
}

/** fg props only when a color exists; an omitted prop keeps the default. */
function fgProps(color: any): Record<string, any> {
  return color != null ? { fg: color } : {}
}

function buildRows(state: PollState | undefined, contextTokens: number | null, contextMax: number | null): Row[] {
  const rows: Row[] = []
  const snap = state?.snapshot
  const metrics = snap?.metrics
  const live = metrics?.live
  const hw = metrics?.hardware
  const engine = metrics?.engine

  const phase = live?.state ?? "idle"
  const queued = live?.queued ?? 0

  // ---- context ----
  {
    const used = contextTokens
    const max = contextMax ?? engine?.max_context ?? null
    if (used != null && max != null && max > 0) {
      const bar = makeBar(used, max, `${compact(used)}/${compact(max)} tok`)
      rows.push({
        label: "context",
        value: `${bar.bar} ${bar.text}`,
        ratio: bar.ratio,
        warn: bar.ratio >= WARN_RATIO && bar.ratio < CRIT_RATIO,
        crit: bar.ratio >= CRIT_RATIO,
      })
    } else {
      const maxText = max != null ? compact(max) : "-"
      rows.push({ label: "context", value: `${"-".repeat(BAR_WIDTH)} tokens ${maxText}` })
    }
  }

  // ---- rates ----
  const decoding = phase === "generating"
  const reading = phase === "reading"
  const decodeText = rate(live?.tok_s) ?? rate(live?.tok_s_mean) ?? "-"
  const prefillText = rate(live?.prefill_tok_s_mean) ?? "-"
  rows.push({ label: "decode", value: decodeText, note: decoding ? "live" : undefined })
  rows.push({ label: "prefill", value: prefillText, note: reading ? "live" : undefined })

  // ---- VRAM ----
  const vram = memoryBar(hw?.gpu_mem_used, hw?.gpu_mem_total)
  if (vram) {
    rows.push({
      label: "vram",
      value: `${vram.bar} ${vram.text}`,
      ratio: vram.ratio,
      warn: vram.ratio >= WARN_RATIO && vram.ratio < CRIT_RATIO,
      crit: vram.ratio >= CRIT_RATIO,
    })
  } else {
    rows.push({ label: "vram", value: "-/- GiB" })
  }

  const gpuBits: string[] = []
  const util = clampPercent(hw?.gpu_util != null ? hw.gpu_util / 100 : null)
  if (util) gpuBits.push(util)
  if (hw?.gpu_temp != null && Number.isFinite(hw.gpu_temp)) gpuBits.push(`${Math.round(hw.gpu_temp)}°C`)
  if (hw?.gpu_power != null && Number.isFinite(hw.gpu_power)) gpuBits.push(`${Math.round(hw.gpu_power)}W`)
  if (gpuBits.length > 0) rows.push({ label: "gpu", value: gpuBits.join(" · ") })

  // ---- RAM ----
  const ram = memoryBar(hw?.ram_used, hw?.ram_total)
  if (ram) {
    rows.push({ label: "ram", value: `${ram.bar} ${ram.text}`, ratio: ram.ratio })
  } else {
    rows.push({ label: "ram", value: "-/- GiB" })
  }

  // ---- phase ----
  const phaseText = queued > 0 ? `${phase} +${queued} queued` : phase
  rows.push({ label: "phase", value: phaseText })

  return rows
}

function rowColor(row: Row, colors: ReturnType<typeof themeColors>): any {
  if (row.crit) return colors.error
  if (row.warn) return colors.warning
  return undefined
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "strata.metrics",
  async setup(context: any) {
    const options = (context?.options ?? {}) as Record<string, any>
    const stopFns: Array<() => void> = []
    let disposePoller: (() => void) | undefined

    const discovery = await discoverServer(
      (await context?.data?.location?.provider?.list?.(context?.location)) ?? (await context?.data?.location?.provider?.list?.()) ?? undefined,
      options,
    )
    if (!discovery) {
      context?.ui?.toast?.show?.({
        variant: "error",
        title: "strata.metrics",
        message: `no endpoint (set plugin option "server")`,
      })
      return
    }
    const { endpoint, source } = discovery

    // -- reactive snapshot -------------------------------------------------
    // Solid signals give live updates when the host re-invokes the render
    // inside a reactive scope; a plain value is the fallback so the plugin
    // still loads in a runtime without a resolvable solid-js.
    let setValue: (state: PollState | undefined) => void
    let getValue: () => PollState | undefined
    try {
      const solid = await import("solid-js")
      const [value, set] = solid.createSignal<PollState | undefined>(undefined)
      setValue = set
      getValue = value
    } catch {
      const listeners = new Set<() => void>()
      let value: PollState | undefined
      setValue = (v) => {
        value = v
        for (const fn of listeners) fn()
      }
      getValue = () => value
    }

    // -- poller -------------------------------------------------------------
    // log the resolved endpoint and auth mode, never the key itself
    console.log(
      `[strata.metrics] polling ${endpoint.baseUrl} (source=${source}, auth=${endpoint.apiKey ? `bearer len=${Math.max(0, String(endpoint.apiKey).length)}` : "none"})`,
    )
    disposePoller = startPoller(endpoint, {
      onUpdate: (state: PollState) => {
        setValue(state)
      },
    })
    stopFns.push(disposePoller)

    // -- slot --------------------------------------------------------------
    const slotKey = options.slot === "footer" ? "prompt.footer" : "sidebar.content"
    const stopSlot = context.ui.slot({
      append: slotKey,
      render: () => {
        try {
          return renderBlock(context, getValue, { options })
        } catch (err) {
          console.log("[strata.metrics] render failed", err)
          return (
            <box>
              <text>strata.metrics render error</text>
            </box>
          )
        }
      },
    }) as unknown as () => void
    stopFns.push(stopSlot)

    return () => {
      for (const fn of stopFns.reverse()) {
        try {
          fn()
        } catch {}
      }
    }
  },
})

export function startPoller(
  endpoint: Endpoint | DiscoveryResult,
  handlers: { onUpdate: (state: PollState) => void },
): () => void {
  // accept either an Endpoint or the DiscoveryResult wrapper from
  // discoverServer; the old code passed the wrapper, which produced the
  // literal URL "<endpoint>/metrics" with endpoint undefined at runtime
  const ep: Endpoint =
    "endpoint" in endpoint && (endpoint as DiscoveryResult).endpoint?.baseUrl
      ? (endpoint as DiscoveryResult).endpoint
      : (endpoint as Endpoint)
  const poller = createPoller(ep, {
    onUpdate: handlers.onUpdate,
  })
  return () => poller.dispose()
}

function renderBlock(
  context: any,
  getValue: () => PollState | undefined,
  opts: { options: Record<string, any> },
): any {
  const state = getValue()
  const showNa = state?.snapshot?.failures != null && state.snapshot.failures > 0
  // stale grace: keep the last good read visible for ~10 s (the poller
  // backoff window) before switching to n/a
  const stale =
    showNa && state?.snapshot?.metrics != null && state.snapshot.at != null
      ? Date.now() - state.snapshot.at < POLL_BACKOFF_MS
      : false
  const colors = themeColors(context)

  // the session context is derived live from the cached message data on the
  // plugin context; the engine's context window comes from the snapshot
  let contextTokens: number | null = null
  try {
    const route = context?.route?.current
    const sid =
      (route?.name === "session" ? (route?.params?.sessionID as string | undefined) : undefined) ??
      (context?.data?.session?.current?.() as string | undefined)
    contextTokens = sessionContextTokens(context?.data, sid)
  } catch {}
  const maxCtx = state?.snapshot?.metrics?.engine?.max_context ?? null
  const width = SIDEBAR_WIDTH - 4

  const rows: Row[] =
    showNa && !stale
      ? [
          { label: "state", value: "n/a" },
          {
            label: "poll",
            value: `${state!.snapshot.failures} failed, retrying`,
          },
          { label: "err", value: (state!.snapshot.error ?? "unreachable").slice(0, width - 8) },
        ]
      : buildRows(state, contextTokens, maxCtx)

  if (stale && rows.length > 0) {
    const first = rows[0]
    rows[0] = {
      ...first,
      note: `stale ${Math.round((Date.now() - (state!.snapshot.at ?? Date.now())) / 1000)}s`,
      warn: true,
    }
  }

  // box + padding
  const labelWidth = Math.max(...rows.map((r) => r.label.length), 6)
  const lines = rows.map((row) => {
    const color = rowColor(row, colors) ?? colors.text
    const label = row.label.padEnd(labelWidth)
    const value = String(row.value).slice(0, Math.max(0, width - labelWidth))
    return (
      <box flexDirection="row" width={width}>
        <text {...fgProps(colors.muted)}>{label}</text>
        <text {...fgProps(color)}>{value}</text>
        {row.note && (
          <text {...fgProps(row.warn ? colors.warning : colors.muted)}> {String(row.note)}</text>
        )}
      </box>
    )
  })

  const title = opts.options.title ?? "Strata"
  return (
    <box flexDirection="column">
      <text {...fgProps(colors.muted)}>{title}</text>
      {lines}
    </box>
  )
}
