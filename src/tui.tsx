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
 *   - prompt reuse     (share of the prompt from KV cache, live or lifetime)
 *   - MoE placement    (share of experts resident in VRAM)
 *   - expert cache hits (share of the newest request's expert lookups
 *                        served from VRAM; hidden when the engine reports none)
 *   - draft acceptance (accepted vs offered speculative drafts, lifetime)
 *   - VRAM            (gpu_mem_used / gpu_mem_total, plus util/temp/power)
 *   - RAM             (ram_used / ram_total)
 *   - CPU             (cpu, load percentage)
 *
 * The server is authenticated with the Bearer key of the OpenCode provider
 * record, when one is configured. Discovery order:
 *   1. provider id/name containing "strata" -> its baseURL/options.apiKey
 *   2. a `server`/`apiKey` plugin option
 *   3. http://127.0.0.1:8080 with no authentication
 */
import { Plugin } from "@opencode/plugin/tui"
import { appendFileSync, chmodSync, readFileSync, renameSync, statSync } from "node:fs"
import { homedir } from "node:os"

/** The TUI runtime's TextAttributes.BOLD (its shim hides the enum). */
const BOLD = 1

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Metrics = {
  engine?: {
    model?: string
    max_context?: number
    version?: string
    arch?: string
    /** share of MoE experts resident in VRAM and on the host (strata-q4-lite) */
    vram_experts?: number
    host_experts?: number
    /** experts resident in VRAM and total experts (main strata engine) */
    expert_slots?: number
    experts?: number
    layers?: number
    /** speculative decoding kind, e.g. "mtp" (multi-token prediction) */
    drafting?: string
    /** live draft acceptance rate fields, if the copy carries them */
    spec?: string
    /** engine generation; bumps on restart and invalidates cached prompts */
    gen?: number
  }
  live?: {
    state?: "idle" | "reading" | "generating" | "unloaded" | string
    queued?: number
    tok_s?: number | null
    tok_s_mean?: number | null
    prefill_tok_s_mean?: number | null
    reused?: number | null
    prompt_total?: number | null
    /** live request figures (null at idle): prompt size, tokens read so far,
     * and generated tokens — the inputs of the monitor's context gauge */
    prompt_tokens?: number | null
    prompt_read?: number | null
    generated?: number | null
  }
  /** finished requests, newest first; [0] is the most recent */
  requests?: Array<{
    prompt_tokens?: number | null
    output_tokens?: number | null
    /** engine generation of the request; a mismatch against engine.gen
     * means the cached prompt no longer describes the slot */
    gen?: number | null
    /** share of the request's expert lookups served from the VRAM cache
     * (0-1); null when the engine reports no expert-cache counters */
    hit_rate?: number | null
    /** share of routed experts read over PCIe or another GPU (0-1),
     * when the engine reports one */
    pcie_share?: number | null
  }>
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
    reused?: number
    output_tokens?: number
    /** speculative decoding: drafts offered vs accepted */
    drafts_offered?: number
    drafts_accepted?: number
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
/** at most one /slots read per this window, whichever trigger fires */
const SLOT_MIN_INTERVAL_MS = 4_000
/** response-body cap; a metrics read never approaches this */
const MAX_BODY_BYTES = 8 * 1024 * 1024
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

/** "99.5%", one decimal, clamped to 0-100 — for figures Strata itself
 * prints with one decimal: the expert cache hit rate reads 99.5%, where
 * the integer rounding of clampPercent would say 100% */
function pct1(ratio: number | null | undefined): string | null {
  if (ratio == null || !Number.isFinite(ratio)) return null
  return `${(Math.max(0, Math.min(1, ratio)) * 100).toFixed(1)}%`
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

/** baseURL under either spelling; nested apiKey objects unwrap to their key */
function baseUrlFrom(opt: any): string | undefined {
  const b = opt?.baseURL ?? opt?.base_url
  return typeof b === "string" && b ? b : undefined
}

function apiKeyFrom(opt: any): string | undefined {
  const k = opt?.apiKey ?? opt?.api_key
  if (typeof k === "string" && k) return k
  if (k && typeof k === "object") {
    const inner = k.key ?? k.value
    if (typeof inner === "string" && inner) return inner
  }
  return undefined
}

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
  // file from disk as a rescue. one scan of the config ids serves the
  // list match and the config-file-only paths below.
  const cfgProviders = providersFromConfigFile()
  const cfgId = Object.keys(cfgProviders).find((id) => /strata/i.test(id))
  const listed = (providers ?? []).find((p: any) =>
    /strata/i.test(`${p?.id ?? ""} ${p?.name ?? ""}`),
  )
  const opt = listed
    ? listed?.options ?? listed?.config?.options
    : cfgId != null
      ? cfgProviders[cfgId]
      : undefined
  const base = baseUrlFrom(opt)
  if (base) {
    return {
      endpoint: { baseUrl: normalizeBaseUrl(base), apiKey: apiKeyFrom(opt) },
      source: "provider",
    }
  }

  // 2b. a config-file provider matched by id only (no list supplied, or the
  // list carried no baseURL); use its baseURL and key together
  if (base == null && cfgId != null) {
    const o = cfgProviders[cfgId]
    if (o?.baseURL) {
      const endpoint = { baseUrl: normalizeBaseUrl(o.baseURL), apiKey: apiKeyFrom(o) }
      debugLine(`discovery via config-file: ${endpoint.baseUrl} key=${keyTag(endpoint.apiKey)}`)
      return { endpoint, source: "config-file" }
    }
  }

  // 2c. no strata-named provider anywhere: still use a config-file key when
  // exactly one provider defines one (single-server setup)
  if (Object.keys(cfgProviders).length === 1) {
    const only = Object.values(cfgProviders)[0]
    const key = apiKeyFrom(only)
    if (key) {
      return {
        endpoint: { baseUrl: FALLBACK_BASE_URL, apiKey: key },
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
      // strip line comments and trailing commas so jsonc parses as JSON.
      // known limitation: these regexes run on raw text, so a string value
      // containing "//", "/*", "*/" or a ", }" sequence could be corrupted or
      // made unparseable. This is a rescue path that fails safe — an
      // unparseable file falls through to the next config source — so a
      // hand-rolled string-aware scanner is not worth the risk here.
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

/** current size of the debug file in bytes; statSync runs once, on the first write */
let debugBytes = 0
let debugSized = false
/** the live file has been chmodded 600; re-armed after each rotation */
let debugChmodded = false

function debugLine(msg: string): void {
  try {
    if (!debugSized) {
      try {
        debugBytes = statSync(DEBUG_FILE).size
      } catch {
        debugBytes = 0 // file absent; the first append creates it
      }
      debugSized = true
    }
    // rotate: keep one generation (.1) instead of deleting, so a crash right
    // after rotation still leaves history; never grow past 1 MiB
    if (debugBytes > 1024 * 1024) {
      try {
        renameSync(DEBUG_FILE, `${DEBUG_FILE}.1`)
      } catch {}
      debugBytes = 0
      debugChmodded = false // the next append creates a fresh file
    }
    const line = `${new Date().toISOString()} ${msg}`
    debugBytes += Buffer.byteLength(line, "utf8") + 1
    appendFileSync(DEBUG_FILE, `${line}\n`)
    // owner-only perms: the file carries a masked key tag, so it must not be
    // world-readable; appendFileSync takes no mode, so set it once per file
    if (!debugChmodded) {
      try {
        chmodSync(DEBUG_FILE, 0o600)
      } catch {}
      debugChmodded = true
    }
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

/** transport choice, resolved on the first request. Process-wide is
 * deliberate: the choice is a property of the host runtime, not of one
 * plugin instance. */
let transportReady: "unknown" | "node" | "fetch" = "unknown"
/** node http(s) module and agent, built once per protocol; keepAlive stays
 * off, so every request still opens a fresh socket without rebuilding these */
const httpMods: Partial<Record<"http" | "https", any>> = {}
const httpAgents: Partial<Record<"http" | "https", any>> = {}

/**
 * Raw GET over node:http(s). Deliberately avoids the global fetch object:
 * the host runtime may patch or wrap it, and its key header handling can
 * differ from the first request (the observed first-ok-then-401 pattern).
 * Each request uses a fresh connection (keep-alive off). */
async function rawGet(url: string, apiKey: string | undefined, timeoutMs: number): Promise<RawResponse> {
  const u = new URL(url)
  const isHttps = u.protocol === "https:"
  const proto: "http" | "https" = isHttps ? "https" : "http"
  let mod: any = httpMods[proto]
  if (!mod) {
    mod = await import(isHttps ? "node:https" : "node:http")
    httpMods[proto] = mod
  }
  return new Promise<RawResponse>((resolve, reject) => {
    let settled = false
    let req: any
    const streams: any[] = []
    const done = (err?: Error, value?: RawResponse): void => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      if (err) reject(err)
      else resolve(value as RawResponse)
      req?.destroy()
      for (const s of streams) s.destroy()
    }
    // node's "timeout" option is an idle timeout; it resets on every byte.
    // a dribbling server stalls such a read forever, so also enforce a hard
    // deadline over the whole exchange.
    const deadline = setTimeout(
      () => done(new Error(`timeout after ${timeoutMs}ms`)),
      timeoutMs,
    )
    // one agent per protocol; keepAlive off keeps the fresh-connection policy
    let agent = httpAgents[proto]
    if (!agent) {
      agent = new mod.Agent({ keepAlive: false })
      httpAgents[proto] = agent
    }
    try {
      req = mod.get(
        {
          hostname: u.hostname,
          port: u.port || (isHttps ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          headers: {
            accept: "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          agent,
        },
        (res: any) => {
          const chunks: Buffer[] = []
          let size = 0
          streams.push(res)
          res.on("data", (c: Buffer) => {
            if (settled) return
            size += c.length
            if (size > MAX_BODY_BYTES) {
              done(new Error(`body exceeds ${MAX_BODY_BYTES} bytes`))
              return
            }
            chunks.push(c)
          })
          res.on("end", () => {
            if (settled) return
            const headers: Record<string, string> = {}
            for (const [k, v] of Object.entries(res.headers ?? {})) {
              headers[k] = Array.isArray(v) ? v.join(", ") : String(v)
            }
            done(undefined, {
              status: res.statusCode ?? 0,
              headers,
              body: Buffer.concat(chunks).toString("utf8"),
            })
          })
          // with no error listener an RST mid-body escapes this promise and
          // crashes the process; route it into the same reject path
          res.on("error", (e: Error) => done(e))
        },
      )
    } catch (e) {
      done(e as Error)
      return
    }
    req.on("error", (e: Error) => done(e))
  })
}

/** plain global-fetch GET (fallback when node:http is not available);
 * mirrors rawGet: redirects are errors, the body is capped */
async function fetchGet(url: string, apiKey: string | undefined, timeoutMs: number): Promise<RawResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { accept: "application/json" }
    if (apiKey) headers.authorization = `Bearer ${apiKey}`
    const res = await fetch(url, { headers, signal: controller.signal, redirect: "error" })
    const flat: Record<string, string> = {}
    res.headers.forEach((v, k) => {
      flat[k] = v
    })
    // stream the body with the same cap rawGet enforces; res.text() would
    // buffer an unbounded response in memory
    let body = ""
    if (res.body) {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_BODY_BYTES) {
          await reader.cancel()
          throw new Error(`body exceeds ${MAX_BODY_BYTES} bytes`)
        }
        body += decoder.decode(value, { stream: true })
      }
      body += decoder.decode()
    } else {
      body = await res.text()
    }
    return { status: res.status, headers: flat, body }
  } finally {
    clearTimeout(timer)
  }
}

async function getJson(url: string, apiKey: string | undefined, timeoutMs: number) {
  if (transportReady === "unknown") {
    try {
      httpMods.http ??= await import("node:http")
      transportReady = "node"
    } catch {
      transportReady = "fetch"
    }
  }
  const res =
    transportReady === "node"
      ? await rawGet(url, apiKey, timeoutMs)
      : await fetchGet(url, apiKey, timeoutMs)
  // a 2xx-only gate: a 3xx (redirect page) is not JSON and a 1xx should never
  // surface, so both report as the failure they are; the fetch path rejects
  // redirects earlier via redirect:"error", so both transports agree
  if (res.status < 200 || res.status >= 300) {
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

// ---------------------------------------------------------------------------
// Poller
// ---------------------------------------------------------------------------
// note: the old per-poll /health probe (server kind) is gone. each probe was
// a second request per cycle; /metrics alone now proves the server is alive.

export type PollState = {
  snapshot: Snapshot
}

export function createPoller(
  endpoint: Endpoint,
  opts: {
    intervalMs?: number
    backoffMs?: number
    timeoutMs?: number
    /** per-instance rolling means, updated from each good read */
    keptMeans: { decode: number | null; prefill: number | null }
    /** called after every state change with the latest PollState */
    onUpdate: (state: PollState) => void
    /** called on clean teardown */
    onDispose?: () => void
  },
): { dispose: () => void } {
  const intervalMs = opts.intervalMs ?? POLL_INTERVAL_MS
  const backoffMs = opts.backoffMs ?? POLL_BACKOFF_MS
  const timeoutMs = opts.timeoutMs ?? POLL_TIMEOUT_MS
  const state: PollState = { snapshot: { failures: 0 } }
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
      // remember the rolling means; the live fields null out ~10 s at idle
      const live = metrics?.live
      if (live?.tok_s_mean != null) opts.keptMeans.decode = live.tok_s_mean
      if (live?.prefill_tok_s_mean != null) opts.keptMeans.prefill = live.prefill_tok_s_mean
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
      // keep the last good metrics in the snapshot: the sidebar holds the
      // previous read with a "stale" note until the grace window runs out,
      // then switches to n/a (see renderBlock)
      setState(() => {
        state.snapshot = {
          ...state.snapshot,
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
// Context figure from /metrics (context bar primary source)
// ---------------------------------------------------------------------------

/**
 * Context used, computed the way the Strata monitor's gauge computes it
 * (contextParts in its web app): while a request runs, its prompt plus what
 * has been read and answered so far; at idle, the last finished request's
 * prompt plus its answer — the full context the next request will carry.
 * The monitor gauge and this function must agree, or the bar disagrees with
 * the monitor it is meant to match.
 *
 * Returns null when the snapshot cannot answer (fields absent, no finished
 * request yet, or the engine restarted since it — a restart drops the cached
 * prompt, and the monitor applies the same generation check), in which case
 * the caller falls back to the /slots record.
 */
function contextUsedFromMetrics(m: Metrics | undefined): number | null {
  const live = m?.live
  const state = live?.state
  if (state === "reading" || state === "generating") {
    const p = live?.prompt_tokens ?? 0
    if (p <= 0) return null
    // reused is the cache-resumed prefix; the rest of the prompt is being
    // read (during prefill) or already read (during generation)
    const cached = Math.min(live?.reused ?? 0, p)
    const read =
      state === "generating"
        ? p - cached
        : Math.min(Math.max(0, (live?.prompt_read ?? 0) - cached), p - cached)
    const answer = state === "generating" ? Math.max(0, live?.generated ?? 0) : 0
    return cached + read + answer
  }
  if (state === "idle") {
    const last = m?.requests?.[0]
    if (!last || last.prompt_tokens == null) return null
    if (m?.engine?.gen != null && last.gen != null && last.gen !== m.engine.gen) return null
    return last.prompt_tokens + (last.output_tokens ?? 0)
  }
  return null
}

// ---------------------------------------------------------------------------
// Strata engine slot state (context bar fallback source)
// ---------------------------------------------------------------------------

/** Per-instance state threaded into querySlotTokens and renderBlock.
 * These were module globals before; two loads would have shared them. */
export type SlotState = {
  /** the latest context token count shown in the bar (from /metrics, or the
   * /slots fallback when the metrics snapshot cannot answer) */
  currentSlot?: { tokens: number }
  /** false after the server answers /slots with 404 (no slot records) */
  slotsSupported: boolean
  /** rolling-window means, kept after the live fields null out at idle */
  keptMeans: { decode: number | null; prefill: number | null }
  /** last non-404 /slots failure message, for deduped diagnostics */
  lastSlotError?: string
}

export const newSlotState = (): SlotState => ({
  slotsSupported: true,
  keptMeans: { decode: null, prefill: null },
})

/**
 * The context size for the bar: a busy slot's prompt size when a slot is
 * active, otherwise the slot's own record. A llama.cpp slot keeps the last
 * full prompt size while idle, which is the number the monitor UI shows.
 * With parallel slots this returns the first busy slot, else the first idle
 * one; a single active session is the expected case.
 */
function slotTokensFrom(slots: unknown): number | null {
  if (!Array.isArray(slots)) return null
  let kept: number | null = null
  for (const s of slots) {
    if (!s) continue
    const n = s.n_prompt_tokens
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) continue
    if (s.is_processing !== false) return n
    if (kept == null) kept = n
  }
  return kept
}
/**
 * Read the current slot-record context size from the Strata engine — the
 * fallback for when the /metrics snapshot cannot answer (see
 * contextUsedFromMetrics). The read sends the provider key when one exists;
 * a 404 stops future reads (the server may answer 404 without slot records).
 * An idle slot still carries its last prompt size, so the read keeps
 * producing a value across idle time.
 */
async function querySlotTokens(endpoint: Endpoint | DiscoveryResult, ss: SlotState): Promise<void> {
  if (!ss.slotsSupported) return
  const ep: Endpoint =
    "endpoint" in endpoint && (endpoint as DiscoveryResult).endpoint?.baseUrl
      ? (endpoint as DiscoveryResult).endpoint
      : (endpoint as Endpoint)
  const base = ep.baseUrl
  if (!base) return
  try {
    const list = await getJson(`${base}/slots`, ep.apiKey, 2_000)
    ss.lastSlotError = undefined
    const used = slotTokensFrom(list)
    if (used == null) return
    if (ss.currentSlot == null || ss.currentSlot.tokens !== used) {
      debugLine(`context tokens: ${used} (slot from ${base})`)
    }
    ss.currentSlot = { tokens: used }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) {
      ss.slotsSupported = false
      debugLine("slot read: no /slots records (404); slot fallback disabled")
    } else if (msg !== ss.lastSlotError) {
      // surface non-404 failures once per distinct error instead of staying
      // silent: a persistent 401/500 would otherwise degrade the bar quietly
      ss.lastSlotError = msg
      debugLine(`slot read failed: ${msg}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

type Row = { label: string; value: string; ratio?: number; note?: string; warn?: boolean; crit?: boolean }

/** Theme colors, tolerant of every known token shape:
 *  - v1 flat: theme.textMuted (hex string or RGBA object)
 *  - v2 nested: theme.text.base
 *  - opentui runtime token: { buffer: { 0: r, 1: g, 2: b, 3: a } } bytes
 * The current runtime exposes no usable textMuted token, so labels and
 * values share one tone: text blended 0.4 toward the background (close to
 * the theme's own muted constant for this palette). Every computed value
 * is a hex string: plain RGBA objects built here crash opentui's fg
 * parser, and renders omit the fg prop entirely when a color is unknown. */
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
  const text = resolve("text")
  const background = resolve("background")
  const rawMuted = resolve("textMuted")
  /** one shared tone: labels and values render the same color */
  const muted =
    (toRGB(rawMuted) ? dimColor(rawMuted, background, 0) : undefined) ??
    (toRGB(text) && toRGB(background) ? dimColor(text, background, 0.4) : undefined)
  return {
    text,
    muted,
    label: muted,
    warning: resolve("warning"),
    error: resolve("error"),
    background,
  }
}

/** fg props only when a color exists; an omitted prop keeps the default. */
function fgProps(color: any): Record<string, any> {
  return color != null ? { fg: color } : {}
}

/** Parse a theme color ("#rgb", "#rrggbb", "#rrggbbaa", an RGBA record, or
 *  an opentui runtime token { buffer: { 0: r, 1: g, 2: b, 3: a } }). */
function toRGB(c: any): { r: number; g: number; b: number; one: boolean } | null {
  if (typeof c === "string") {
    const m = c.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
    if (!m) return null
    let hex = m[1]
    if (hex.length === 3) hex = [...hex].map((ch) => ch + ch).join("")
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      one: false,
    }
  }
  if (c && typeof c === "object") {
    // opentui runtime token: { buffer: { 0: r, 1: g, 2: b, 3: a } } bytes
    const buf = c.buffer
    if (buf && typeof buf === "object") {
      const r = buf[0]
      const g = buf[1]
      const b = buf[2]
      if (typeof r === "number" && typeof g === "number" && typeof b === "number") {
        return { r, g, b, one: false }
      }
    }
    if (typeof c.r !== "number" || typeof c.g !== "number" || typeof c.b !== "number") return null
    return { r: c.r, g: c.g, b: c.b, one: c.r <= 1 && c.g <= 1 && c.b <= 1 }
  }
  return null
}

/** Blend a color toward another (default a neutral gray) by `amount` (0-1).
 * Always a "#rrggbb" string: the runtime's fg parser rejects blends made
 * of plain RGBA objects built here, and a string is the safest shape. */
function dimColor(color: any, toward: any, amount = 0.7): any {
  const c = toRGB(color)
  if (!c) return toRGB(toward) ? toward : undefined
  const m = toRGB(toward) ?? (c.one ? { r: 0.45, g: 0.45, b: 0.45, one: true } : { r: 115, g: 115, b: 115, one: false })
  const mix = (a: number, b: number) => a + (b - a) * amount
  const r = mix(c.r, m.r)
  const g = mix(c.g, m.g)
  const b = mix(c.b, m.b)
  const scale = (v: number) => Math.round(Math.max(0, Math.min(255, c.one ? v * 255 : v)))
  const hex2 = (v: number) => scale(v).toString(16).padStart(2, "0")
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`
}

function buildRows(
  state: PollState | undefined,
  contextTokens: number | null,
  contextMax: number | null,
  ss: SlotState,
): Row[] {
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
      const bar = makeBar(used, max, `${clampPercent(used / max)} ${compact(used)}/${compact(max)}`)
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
  // value: the instantaneous rate while active, else the rolling mean;
  // the mean comes from the live fields, else the last seen value
  const decoding = phase === "generating"
  const reading = phase === "reading"
  const decodeText = rate(live?.tok_s) ?? rate(live?.tok_s_mean) ?? rate(ss.keptMeans.decode) ?? "-"
  const prefillText = rate(live?.prefill_tok_s_mean) ?? rate(ss.keptMeans.prefill) ?? "-"
  rows.push({
    label: "decode",
    value: decodeText,
    note:
      decoding
        ? "live"
        : live?.tok_s == null && decodeText !== "-"
          ? "mean"
          : undefined,
  })
  rows.push({
    label: "prefill",
    value: prefillText,
    note: reading ? "live" : prefillText !== "-" ? "mean" : undefined,
  })

  // ---- reuse ----
  // share of the prompt served from KV cache: the live ratio for the
  // current request, else the lifetime ratio from totals
  const liveRatio =
    live?.reused != null && live?.prompt_total != null && live.prompt_total > 0
      ? live.reused / live.prompt_total
      : null
  const lifetimeRatio =
    metrics?.totals?.reused != null &&
    metrics.totals.prompt_tokens != null &&
    metrics.totals.prompt_tokens > 0
      ? metrics.totals.reused / metrics.totals.prompt_tokens
      : null
  rows.push({
    label: "reuse",
    value: clampPercent(liveRatio ?? lifetimeRatio) ?? "-",
    note: liveRatio != null ? "live" : lifetimeRatio != null ? "lifetime" : undefined,
  })

  // ---- MoE placement ----
  // share of the experts resident in VRAM (the rest run on the host)
  const vramExperts = engine?.vram_experts ?? engine?.expert_slots
  const totalExperts =
    engine?.vram_experts != null && engine?.host_experts != null
      ? engine.vram_experts + engine.host_experts
      : engine?.experts
  if (vramExperts != null && totalExperts != null && totalExperts > 0) {
    const ratio = vramExperts / totalExperts
    rows.push({
      label: "moe",
      value: clampPercent(ratio) ?? "-",
      note: `${compact(vramExperts, 0)}/${compact(totalExperts, 0)}`,
    })
  }

  // ---- expert cache hit ----
  // share of the newest finished request's expert lookups served from the
  // VRAM cache instead of host RAM, with the PCIe-read share beside it when
  // the engine reports one. The counters are absent on unified memory (no
  // cache to hit) and on native-pack serving, which omits them today, so
  // the row stays hidden until a request carries a figure.
  const lastReq = metrics?.requests?.[0]
  const hit = pct1(lastReq?.hit_rate)
  if (hit != null) {
    rows.push({
      label: "hit",
      value: hit,
      note:
        lastReq?.pcie_share != null && Number.isFinite(lastReq.pcie_share)
          ? `+${(Math.max(0, lastReq.pcie_share) * 100).toFixed(1)}% PCIe`
          : undefined,
    })
  }

  // ---- draft acceptance ----
  // drafts accepted vs offered, lifetime; the spec kind shows when present
  const offered = metrics?.totals?.drafts_offered ?? 0
  const accepted = metrics?.totals?.drafts_accepted ?? 0
  const acRatio = offered > 0 ? accepted / offered : null
  // "off" means no external drafter (MTP/DFlash2), but the engine can still
  // report its built-in suffix drafts; don't label those as a drafter mode
  const activeDrafter =
    engine?.drafting && engine.drafting !== "off" ? engine.drafting : undefined
  if (engine?.drafting || acRatio != null) {
    rows.push({
      label: "draft",
      value: acRatio != null ? (clampPercent(acRatio) ?? "-") : (engine?.drafting ?? "-"),
      note:
        acRatio != null
          ? (activeDrafter ?? (engine?.drafting ? undefined : "accepted"))
          : undefined,
    })
  }

  // ---- GPU ----
  const gpuBits: string[] = []
  // Strata reports gpu_util as a 0-100 percentage; a 0-1 server would read "0%"
  const util = clampPercent(hw?.gpu_util != null ? hw.gpu_util / 100 : null)
  if (util) gpuBits.push(util)
  if (hw?.gpu_temp != null && Number.isFinite(hw.gpu_temp)) gpuBits.push(`${Math.round(hw.gpu_temp)}°C`)
  if (hw?.gpu_power != null && Number.isFinite(hw.gpu_power)) gpuBits.push(`${Math.round(hw.gpu_power)}W`)
  if (gpuBits.length > 0) rows.push({ label: "gpu", value: gpuBits.join(" · ") })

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

  // ---- CPU ----
  // Strata reports cpu as a 0-100 percentage, same unit as gpu_util
  const cpu = clampPercent(hw?.cpu != null ? hw.cpu / 100 : null)
  if (cpu) rows.push({ label: "cpu", value: cpu })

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
    // per-instance state (context record, rolling means)
    const ss = newSlotState()
    let disposePoller: (() => void) | undefined
    // render-failure dedupe: signature of the last logged error and its count
    let lastRenderSig = ""
    let renderErrCount = 0

    // a throwing provider list must not kill setup before discovery can log;
    // discoverServer already treats a missing list as "fall through" to the
    // config file and localhost sources
    let listedProviders: readonly any[] | undefined
    try {
      listedProviders =
        (await context?.data?.location?.provider?.list?.(context?.location)) ??
        (await context?.data?.location?.provider?.list?.()) ??
        undefined
    } catch {
      // leave undefined; discovery falls back
    }
    const discovery = await discoverServer(listedProviders, options)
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
    let getValue: (() => PollState | undefined) & { slotTokens?: () => number | null }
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

    // context source: the Strata monitor's own gauge figure, computed from
    // the 2 s /metrics poll (the live request's prompt plus what has been
    // read and answered while a request runs; the last finished request's
    // prompt plus answer at idle), so the bar matches the monitor with no
    // second request. When the snapshot cannot answer (live fields absent,
    // engine restarted, no finished request yet), fall back to the engine's
    // /slots record, gated to one read per SLOT_MIN_INTERVAL_MS. A signal
    // poke only fires when the token count changes.
    let contextFromMetrics = false
    let slotInFlight = false
    let lastSlotTry = 0
    // null, not undefined: the first read (no slot yet) is also null, so the
    // initial state does not trigger a phantom poke
    let lastPoked: number | null = null
    const pokeIfTokensChanged = () => {
      const tokens = ss.currentSlot?.tokens ?? null
      if (tokens === lastPoked) return
      lastPoked = tokens
      setValue(getValue())
    }
    /** adopt the monitor-faithful context figure when the snapshot can answer
     * (see contextUsedFromMetrics); returns false when it cannot, leaving the
     * /slots fallback in charge. Runs before setValue, so one notification
     * carries both the metrics and the tokens. */
    const applyContextFromMetrics = (state: PollState): boolean => {
      const used = contextUsedFromMetrics(state.snapshot.metrics)
      if (used == null || !Number.isFinite(used)) return false
      if (ss.currentSlot?.tokens !== used) {
        debugLine(`context tokens: ${used} (metrics from ${endpoint.baseUrl})`)
        ss.currentSlot = { tokens: used }
      }
      return true
    }
    const pollTokens = async () => {
      if (slotInFlight) return
      const now = Date.now()
      if (now - lastSlotTry < SLOT_MIN_INTERVAL_MS) return
      lastSlotTry = now
      slotInFlight = true
      try {
        await querySlotTokens(endpoint, ss)
        pokeIfTokensChanged()
      } catch {
      } finally {
        slotInFlight = false
      }
    }
    // backstop: the poller's onUpdate already pokes pollTokens on every poll,
    // so this only matters if that ever stops firing; the 4 s gate dominates
    const tokenTimer = setInterval(() => {
      if (!contextFromMetrics) void pollTokens()
    }, 5_000)
    stopFns.push(() => clearInterval(tokenTimer))

    disposePoller = startPoller(endpoint, {
      keptMeans: ss.keptMeans,
      onUpdate: (state: PollState) => {
        contextFromMetrics = applyContextFromMetrics(state)
        setValue(state)
        if (!contextFromMetrics) void pollTokens()
      },
    })
    stopFns.push(disposePoller)

    // render reads tokens through this getter
    getValue.slotTokens = () => ss.currentSlot?.tokens ?? null

    // -- slot --------------------------------------------------------------
    const slotKey = options.slot === "footer" ? "prompt.footer" : "sidebar.content"
    const stopSlot = context.ui.slot({
      append: slotKey,
      render: () => {
        try {
          return renderBlock(context, getValue, { options, ss })
        } catch (err) {
          // console lines never reach the OpenCode log; put the stack where
          // the diagnostics file lives. Dedupe: a persistently throwing render
          // would otherwise write a full stack every frame; log the first
          // occurrence in full and repeats only as a count.
          const sig = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
          if (sig !== lastRenderSig) {
            lastRenderSig = sig
            renderErrCount = 1
            debugLine(
              `render failed: ${err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err)}`,
            )
          } else if (++renderErrCount % 50 === 0) {
            debugLine(`render failed x${renderErrCount} (same error): ${sig}`)
          }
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
  handlers: { onUpdate: (state: PollState) => void; keptMeans: { decode: number | null; prefill: number | null } },
): () => void {
  // accept either an Endpoint or the DiscoveryResult wrapper from
  // discoverServer; the old code passed the wrapper, which produced the
  // literal URL "<endpoint>/metrics" with endpoint undefined at runtime
  const ep: Endpoint =
    "endpoint" in endpoint && (endpoint as DiscoveryResult).endpoint?.baseUrl
      ? (endpoint as DiscoveryResult).endpoint
      : (endpoint as Endpoint)
  const poller = createPoller(ep, {
    keptMeans: handlers.keptMeans,
    onUpdate: handlers.onUpdate,
  })
  return () => poller.dispose()
}

function renderBlock(
  context: any,
  getValue: (() => PollState | undefined) & { slotTokens?: () => number | null },
  opts: { options: Record<string, any>; ss: SlotState },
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

  // the used tokens come from the engine's slot record, not from OpenCode
  // message history; the window size comes from the snapshot
  const maxCtx = state?.snapshot?.metrics?.engine?.max_context ?? null
  const width = SIDEBAR_WIDTH - 4
  const contextTokens = (getValue.slotTokens?.() ?? null) as number | null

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
      : buildRows(state, contextTokens, maxCtx, opts.ss)

  if (stale && rows.length > 0) {
    const first = rows[0]
    rows[0] = {
      ...first,
      note: `stale ${Math.round((Date.now() - (state!.snapshot.at ?? Date.now())) / 1000)}s`,
      warn: true,
    }
  }

  // box + padding
  // the 8 floor keeps an empty rows list from collapsing labelWidth to
  // -Infinity, where padEnd throws a RangeError
  const labelWidth = Math.max(8, ...rows.map((r) => r.label.length))
  // labels are quieter than values; warn/crit rows keep full color
  const labelColor = colors.label ?? colors.muted ?? colors.text
  const baseColor = colors.muted ?? colors.text
  const lines = rows.map((row) => {
    const color = rowColor(row, colors) ?? baseColor
    const label = row.label.padEnd(labelWidth)
    const value = String(row.value).slice(0, Math.max(0, width - labelWidth))
    return (
      <box flexDirection="row" width={width}>
        <text {...fgProps(labelColor)}>{label}</text>
        <text {...fgProps(color)}>{value}</text>
        {row.note && (
          <text {...fgProps(row.warn ? colors.warning : labelColor)}> {String(row.note)}</text>
        )}
      </box>
    )
  })

  const title = opts.options.title ?? "Strata"
  return (
    <box flexDirection="column">
      <text {...fgProps(colors.text)} attributes={BOLD}>
        {title}
      </text>
      {lines}
    </box>
  )
}
