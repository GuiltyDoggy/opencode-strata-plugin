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
import { appendFileSync, readFileSync } from "node:fs"
import { homedir } from "node:os"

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
/** failure diagnostics land here; the OpenCode log misses plugin console lines */
const DEBUG_FILE = "/tmp/strata-metrics-debug.log"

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

  // 2. a provider whose id or name contains "strata"; the provider record
  // in the plugin context can lack the key, so also read the user's config
  // file from disk as a rescue
  const cfgProviders = providersFromConfigFile()
  const match =
    (providers ?? []).find((p: any) => /strata/i.test(`${p?.id ?? ""} ${p?.name ?? ""}`)) ??
    (Object.keys(cfgProviders).find((id) => /strata/i.test(id))
      ? { id: Object.keys(cfgProviders).find((id) => /strata/i.test(id)), options: cfgProviders[Object.keys(cfgProviders).find((id) => /strata/i.test(id)) as string] }
      : undefined)
  const opt = match?.options ?? match?.config?.options
  const base = opt?.baseURL ?? opt?.base_url
  if (base) {
    const key = opt?.apiKey ?? opt?.api_key ?? (typeof opt?.apiKey === "object" ? opt.apiKey?.key : undefined)
    if (typeof key === "string" && key) {
      return { endpoint: { baseUrl: normalizeBaseUrl(base), apiKey: key }, source: "provider" }
    }
    return { endpoint: { baseUrl: normalizeBaseUrl(base) }, source: "provider" }
  }

  // 2b. a config-file provider matched by id only (no list supplied, or the
  // list carried no baseURL); use its baseURL and key together
  if (base == null && Object.keys(cfgProviders).length > 0) {
    const id = Object.keys(cfgProviders).find((id) => /strata/i.test(id))
    const o = id ? cfgProviders[id] : undefined
    if (o?.baseURL) {
      const endpoint = { baseUrl: normalizeBaseUrl(o.baseURL), apiKey: o.apiKey }
      debugLine(`discovery via config-file: ${endpoint.baseUrl} key=${keyTag(endpoint.apiKey)}`)
      return { endpoint, source: "config-file" }
    }
  }

  // 2c. no strata-named provider anywhere: still use a config-file key when
  // exactly one provider defines one (single-server setup)
  if (Object.keys(cfgProviders).length === 1) {
    const only = Object.values(cfgProviders)[0]
    if (only?.apiKey) {
      return {
        endpoint: { baseUrl: FALLBACK_BASE_URL, apiKey: only.apiKey },
        source: "config-file-key",
      }
    }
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
// Config-file fallback
// ---------------------------------------------------------------------------

/** A provider's option record, as written in opencode.json(c). */
type ProviderOptions = { baseURL?: string; apiKey?: string }

/**
 * Read the user's OpenCode config straight from disk and return every
 * provider record's options. The plugin context does not always expose the
 * key (or lists providers without options), so this rescues the Bearer key
 * when the runtime cannot supply it.
 */
function providersFromConfigFile(): Record<string, ProviderOptions> {
  const out: Record<string, ProviderOptions> = {}
  const home = homedir?.() ?? ""
  if (!home) return out
  for (const rel of [".config/opencode/opencode.jsonc", ".config/opencode/opencode.json", ".opencode/opencode.jsonc", ".opencode/opencode.json"]) {
    const p = `${home}/${rel}`
    try {
      const text = readFileSync(p, "utf8")
      // strip line comments and trailing commas so jsonc parses as JSON
      const cleaned = text
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/,(\s*[}\]])/g, "$1")
      const parsed = JSON.parse(cleaned)
      const providers = parsed?.provider ?? {}
      for (const [id, rec] of Object.entries<any>(providers)) {
        const o = rec?.options
        if (o && typeof o === "object") out[id] = { baseURL: o.baseURL, apiKey: o.apiKey }
      }
      if (Object.keys(out).length > 0) break
    } catch {
      // file absent or unparseable; try the next path
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// API probing
// ---------------------------------------------------------------------------

/** masked key identity for logs; never the key itself */
function keyTag(apiKey: string | undefined): string {
  if (!apiKey) return "none"
  return `len=${apiKey.length} ..${apiKey.slice(-4)}`
}

function debugLine(msg: string): void {
  try {
    appendFileSync(DEBUG_FILE, `${new Date().toISOString()} ${msg}\n`)
  } catch {}
}

type RawResponse = { status: number; headers: Record<string, string>; body: string }

/** one-line reason for a failed HTTP exchange, safe for the sidebar */
function httpFailText(url: string, res: RawResponse, via: string, auth: string): string {
  let path = url
  try {
    path = new URL(url).pathname
  } catch {}
  const bits: string[] = []
  for (const h of ["www-authenticate", "server", "content-type"]) {
    if (res.headers[h] != null) bits.push(`${h}=${res.headers[h]}`)
  }
  return `HTTP ${res.status} on ${path} via ${via} auth=${auth} ${bits.join(" ")}`
}

/** transport choice, resolved on the first request */
let transportReady: "unknown" | "node" | "fetch" = "unknown"

/**
 * Raw GET over node:http(s). Deliberately avoids the global fetch object:
 * the host runtime may patch or wrap it, and its key header handling can
 * differ from the first request (the observed first-ok-then-401 pattern).
 * Each request uses a fresh connection (keep-alive off). */
async function rawGet(url: string, apiKey: string | undefined, timeoutMs: number): Promise<RawResponse> {
  const u = new URL(url)
  const isHttps = u.protocol === "https:"
  const mod: any = await import(isHttps ? "node:https" : "node:http")
  return new Promise<RawResponse>((resolve, reject) => {
    const req = mod.get(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        headers: {
          accept: "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        agent: new mod.Agent({ keepAlive: false }),
        timeout: timeoutMs,
      },
      (res: any) => {
        const chunks: Buffer[] = []
        res.on("data", (c: Buffer) => chunks.push(c))
        res.on("end", () => {
          const headers: Record<string, string> = {}
          for (const [k, v] of Object.entries(res.headers ?? {})) {
            headers[k] = Array.isArray(v) ? v.join(", ") : String(v)
          }
          resolve({
            status: res.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)))
    req.on("error", reject)
  })
}

/** plain global-fetch GET (fallback when node:http is not available) */
async function fetchGet(url: string, apiKey: string | undefined, timeoutMs: number): Promise<RawResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { accept: "application/json" }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const res = await fetch(url, { headers, signal: controller.signal })
    const flat: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      flat[k] = v
    })
    return { status: res.status, headers: flat, body: await res.text() }
  } finally {
    clearTimeout(timer)
  }
}

async function getJson(url: string, apiKey: string | undefined, timeoutMs: number) {
  if (transportReady === "unknown") {
    try {
      await import("node:http")
      transportReady = "node"
    } catch {
      transportReady = "fetch"
    }
  }
  const res =
    transportReady === "node"
      ? await rawGet(url, apiKey, timeoutMs)
      : await fetchGet(url, apiKey, timeoutMs)
  if (res.status >= 400) {
    const via = transportReady === "node" ? "node-http" : "fetch"
    const auth = apiKey ? `key len=${apiKey.length}` : "no key"
    throw new Error(httpFailText(url, res, via, auth))
  }
  try {
    return JSON.parse(res.body) as any
  } catch {
    throw new Error(`bad JSON from ${url}: ${res.body.slice(0, 120)}`)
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
      if (failures > 0) debugLine(`poll recovered after ${failures} failures`)
      failures = 0
      lastError = undefined
      setState(() => {
        state.snapshot = { metrics, at: Date.now(), failures: 0 }
      })
      schedule(intervalMs)
    } catch (err) {
      failures += 1
      lastError = err instanceof Error ? err.message : String(err)
      debugLine(`poll failed (${failures}): ${lastError} key=${keyTag(endpoint.apiKey)}`)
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
    if (!messages || !Array.isArray(messages) || messages.length === 0) return null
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
// Local query API fallback
// ---------------------------------------------------------------------------

/** The background service record: url and basic-auth password. */
type ServiceInfo = { url: string; password?: string }

let cachedService: ServiceInfo | null | undefined
let cachedToken: { id: string; tokens: number | null; at: number } | undefined

function serviceInfo(): ServiceInfo | null {
  if (cachedService !== undefined) return cachedService
  cachedService = null
  try {
    const home = homedir?.() ?? ""
    const raw = readFileSync(`${home}/.local/state/opencode/service.json`, "utf8")
    const j = JSON.parse(raw)
    if (typeof j?.url === "string" && j.url) {
      cachedService = { url: j.url.replace(/\/+$/, ""), password: j.password }
    }
  } catch {}
  return cachedService
}

/** GET with basic auth (opencode:<password>), tolerant of failures. */
async function serviceGet(path: string, timeoutMs = 3_000): Promise<any | undefined> {
  const svc = serviceInfo()
  if (!svc) return undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { accept: "application/json" }
    if (svc.password) {
      headers.authorization =
        `Basic ${Buffer.from(`opencode:${svc.password}`).toString("base64")}`
    }
    const res = await fetch(`${svc.url}${path}`, { headers, signal: controller.signal })
    if (!res.ok) return undefined
    return await res.json()
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Current session id + best token count, from the local service API.
 * The plugin context does not reliably expose the session record in v2.5,
 * so the sidebar's context bar reads the same records the session API does.
 * Results are cached for 2 s to stay cheap when the TUI renders often.
 */
export async function querySessionTokens(): Promise<{
  id: string | undefined
  tokens: number | null
} | null> {
  const svc = serviceInfo()
  if (!svc) return null
  const sessions = await serviceGet("/api/session")
  const list: any[] = Array.isArray(sessions?.data) ? sessions.data : Array.isArray(sessions) ? sessions : []
  if (list.length === 0) return null
  // pick the most recently updated session
  const latest = [...list].sort(
    (a, b) => Number(b?.time?.updated ?? 0) - Number(a?.time?.updated ?? 0),
  )[0]
  if (!latest?.id) return null
  if (cachedToken && cachedToken.id === latest.id && Date.now() - cachedToken.at < 2_000) {
    return { id: latest.id, tokens: cachedToken.tokens }
  }
  const messages = await serviceGet(`/api/session/${latest.id}/message`)
  const mlist: any[] = Array.isArray(messages?.data) ? messages.data : Array.isArray(messages) ? messages : []
  // the largest (input + output) seen is the largest context the
  // conversation has reached (input holds the full prompt + cache read)
  let best: number | null = null
  for (const m of mlist) {
    const info = m?.info ?? m
    const usage = info?.tokens ?? null
    const sum =
      usage?.input != null
        ? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cache?.read ?? 0)
        : undefined
    if (typeof sum === "number" && Number.isFinite(sum) && (best == null || sum > best)) best = sum
  }
  cachedToken = { id: latest.id, tokens: best, at: Date.now() }
  return { id: latest.id, tokens: best }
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
    let getValue: (() => PollState | undefined) & { sessionTokens?: () => number | null }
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
    const setupLine = `[strata.metrics] setup: polling ${endpoint.baseUrl} (source=${source}, auth=${keyTag(endpoint.apiKey)})`
    debugLine(setupLine)
    console.log(setupLine)

    // session tokens come from OpenCode's local service API; refreshed on a
    // slow loop and on every metrics poll, then shown in the context bar
    let currentTokens: number | null = null
    const pollTokens = async () => {
      try {
        const r = await querySessionTokens()
        if (r && r.tokens != null && r.tokens !== currentTokens) {
          currentTokens = r.tokens
          debugLine(`context tokens: ${r.tokens} (session ${r.id})`)
          setValue(getValue())
        } else if (r && r.tokens == null && currentTokens != null) {
          // keep the last known count rather than flapping the bar
        }
      } catch {}
    }
    const tokenTimer = setInterval(() => void pollTokens(), 5_000)
    void pollTokens()
    stopFns.push(() => clearInterval(tokenTimer))

    disposePoller = startPoller(endpoint, {
      onUpdate: (state: PollState) => {
        setValue(state)
        void pollTokens()
      },
    })
    stopFns.push(disposePoller)

    // render reads tokens through this getter
    getValue.sessionTokens = () => currentTokens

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
  getValue: (() => PollState | undefined) & { sessionTokens?: () => number | null },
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

  // the session context is derived from OpenCode's own session storage; the
  // engine's context window comes from the snapshot
  const maxCtx = state?.snapshot?.metrics?.engine?.max_context ?? null
  const width = SIDEBAR_WIDTH - 4
  const contextTokens = (getValue.sessionTokens?.() ?? null) as number | null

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
  const labelWidth = Math.max(...rows.map((r) => r.label.length), 8)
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
