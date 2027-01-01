import path from "path"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { KILO_PROXY_USER_AGENT, loadDefaultCandidates, normalizeProxy } from "./kilo-proxy-sources.js"

export const KILO_BASE_URL = "https://api.kilo.ai/api/gateway"
const KILO_CHAT_URL = `${KILO_BASE_URL}/chat/completions`

const DIRECT_COOLDOWN_MS = 60_000
// Any Kilo 429 switches straight to a proxy; the direct path stays cool long enough that the next call
// does not pay for another direct rejection first.
const QUOTA_DIRECT_COOLDOWN_MS = 5 * 60_000
const PROXY_QUOTA_COOLDOWN_MS = 30 * 60_000
const PROXY_COOLDOWN_MS = 5 * 60_000
const VALIDATION_FAILURE_COOLDOWN_MS = 10 * 60_000
const HEALTHY_TTL_MS = 5 * 60_000
// A lookup that proved the pool dead spares the next few minutes from repeating it, which matters when a
// team fires parallel Kilo requests through one exhausted IP.
const LOOKUP_EXHAUSTED_TTL_MS = 3 * 60_000
// Public proxies are mostly dead or slow, so a lookup validates wide concurrent batches before giving up.
const LOOKUP_BUDGET_MS = 25_000
const MAX_VALIDATIONS_PER_LOOKUP = 640
const VALIDATION_BATCH_SIZE = 128
const VALIDATION_TIMEOUT_MS = 7_000
const PROXY_HEADER_TIMEOUT_MS = 10_000
const DEFAULT_MAX_PROXY_ATTEMPTS = 8
// Limits and gateway/proxy errors rotate immediately instead of surfacing after a retry delay.
const FAILOVER_STATUSES = new Set([403, 407, 408, 425, 429])
const KILO_PROXY_CACHE_FILE = "kilo-proxy.json"
const KILO_PROXY_CACHE_LIMIT = 20
const KILO_VALIDATION_PROBE = JSON.stringify({
  model: "kilo-auto/free",
  messages: [{ role: "user", content: "Reply with OK" }],
  max_tokens: 1,
  stream: false,
})
const KILO_QUOTA_TEXT = /PROMOTION_MODEL_LIMIT_REACHED|Sign up for free to continue/i
const KILO_QUOTA_HELP =
  "Kilo free-tier quota for this IP is exhausted (anonymous allowance, shared and reset hourly). Wait for the next window, set KILO_API_KEY for a per-account quota, or choose a non-Kilo model."

type FetchInput = Parameters<typeof fetch>[0]

export interface KiloProxyOptions {
  /** Fetch implementation used for direct, source, validation and proxied requests. Defaults to global fetch. */
  readonly fetch?: typeof globalThis.fetch
  /** Candidate proxy addresses; defaults to the public HTTP proxy lists. */
  readonly loadCandidates?: (signal?: AbortSignal) => Promise<readonly string[]>
  /** Whether a proxy can reach the Kilo gateway. */
  readonly validate?: (proxy: string, signal?: AbortSignal) => Promise<boolean>
  readonly now?: () => number
  readonly maxProxyAttempts?: number
  readonly proxyHeaderTimeoutMs?: number
  /** Direct cooldown after a gateway error or transport failure. */
  readonly directCooldownMs?: number
  /** Direct cooldown after any 429 limit response. */
  readonly quotaDirectCooldownMs?: number
  /** Proxy cooldown when the proxy itself answers with a 429 limit. */
  readonly proxyQuotaCooldownMs?: number
  /** How long a lookup that found no proxy short-circuits later lookups. */
  readonly lookupExhaustedTtlMs?: number
  /** Remembers working proxies across sessions; omitted disables the cache (tests stay hermetic). */
  readonly loadCache?: () => Promise<readonly string[]>
  readonly saveCache?: (proxies: readonly string[]) => Promise<void>
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError")
}

function throwIfAborted(signal: AbortSignal | null | undefined) {
  if (signal?.aborted) throw abortReason(signal)
}

async function discard(response: Response | undefined) {
  if (!response?.body) return
  try {
    await response.body.cancel()
  } catch {}
}

/**
 * Public proxies can answer `/models` while their egress IP is still blocked from chat completions, so
 * validation sends the smallest real chat request and accepts only a completion response.
 */
async function validateProxy(
  fetchImpl: typeof globalThis.fetch,
  proxy: string,
  signal?: AbortSignal,
  timeoutMs = VALIDATION_TIMEOUT_MS,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetchImpl(KILO_CHAT_URL, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": KILO_PROXY_USER_AGENT,
      },
      body: KILO_VALIDATION_PROBE,
      proxy,
      signal: combined,
      timeout: false,
    })
    if (response.status !== 200) {
      await discard(response)
      return false
    }
    const data: unknown = await response.json()
    return isRecord(data) && Array.isArray(data.choices) && data.choices.length > 0
  } catch {
    return false
  }
}

/**
 * Kilo answers anonymous quota exhaustion with a signup pitch and no retry window. Rebuild such a 429's body
 * with actionable guidance while keeping its status and headers (including `x-should-retry`) intact, so the
 * session shows what to do instead of Kilo's marketing copy.
 */
async function settleQuota429(response: Response): Promise<Response> {
  // Read a clone so a non-quota 429 keeps its original body intact for the caller.
  const text = await response.clone().text().catch(() => "")
  if (!KILO_QUOTA_TEXT.test(text)) return response
  let body = text
  try {
    const data: unknown = JSON.parse(text)
    if (isRecord(data)) {
      body = JSON.stringify({
        ...data,
        ...(isRecord(data.error) ? { error: { ...data.error, message: KILO_QUOTA_HELP } } : {}),
        message: KILO_QUOTA_HELP,
      })
    }
  } catch {}
  return new Response(body, { status: response.status, headers: response.headers })
}

function isFailoverStatus(status: number) {
  return status >= 500 || FAILOVER_STATUSES.has(status)
}

/** Loads remembered working proxies from the global cache directory; returns [] when absent or unreadable. */
export async function loadProxyCache(): Promise<readonly string[]> {
  try {
    const file = Bun.file(path.join(Global.Path.cache, KILO_PROXY_CACHE_FILE))
    if (!(await file.exists())) return []
    const data: unknown = await file.json()
    if (!isRecord(data) || !Array.isArray(data.proxies)) return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const entry of data.proxies) {
      const proxy = typeof entry === "string" ? normalizeProxy(entry) : undefined
      if (!proxy || seen.has(proxy)) continue
      seen.add(proxy)
      result.push(proxy)
      if (result.length >= KILO_PROXY_CACHE_LIMIT) break
    }
    return result
  } catch {
    return []
  }
}

/** Persists the most recently working proxies so later sessions skip proxy discovery. */
export async function saveProxyCache(proxies: readonly string[]): Promise<void> {
  try {
    await Bun.write(
      path.join(Global.Path.cache, KILO_PROXY_CACHE_FILE),
      JSON.stringify({ proxies: proxies.slice(0, KILO_PROXY_CACHE_LIMIT), updatedAt: Date.now() }),
    )
  } catch {}
}

async function prepareRequest(input: FetchInput, init?: BunFetchRequestInit) {
  const options: BunFetchRequestInit = { ...(init ?? {}) }
  delete options.proxy
  if (typeof ReadableStream !== "undefined" && options.body instanceof ReadableStream) {
    options.body = await new Response(options.body).arrayBuffer()
    delete options.duplex
  }
  return options
}

function attemptInput(input: FetchInput, options: BunFetchRequestInit): FetchInput {
  return input instanceof Request && (options.body === undefined || options.body === null)
    ? (input.clone() as FetchInput)
    : input
}

/**
 * Fetch for keyless Kilo requests. Limits, gateway errors, and transport failures immediately switch to
 * validated public HTTP proxies, rotating on every subsequent failure while keeping a working proxy sticky.
 */
export function createKiloProxyFetch(options: KiloProxyOptions = {}): typeof globalThis.fetch {
  const baseFetch = options.fetch ?? globalThis.fetch
  const loadCandidates = options.loadCandidates ?? ((signal?: AbortSignal) => loadDefaultCandidates(baseFetch, signal))
  const validate =
    options.validate ?? ((proxy: string, signal?: AbortSignal) => validateProxy(baseFetch, proxy, signal))
  const now = options.now ?? Date.now
  const maxProxyAttempts = options.maxProxyAttempts ?? DEFAULT_MAX_PROXY_ATTEMPTS
  const proxyHeaderTimeoutMs = options.proxyHeaderTimeoutMs ?? PROXY_HEADER_TIMEOUT_MS
  const directCooldownMs = options.directCooldownMs ?? DIRECT_COOLDOWN_MS
  const quotaDirectCooldownMs = options.quotaDirectCooldownMs ?? QUOTA_DIRECT_COOLDOWN_MS
  const proxyQuotaCooldownMs = options.proxyQuotaCooldownMs ?? PROXY_QUOTA_COOLDOWN_MS
  const lookupExhaustedTtlMs = options.lookupExhaustedTtlMs ?? LOOKUP_EXHAUSTED_TTL_MS
  const loadCache = options.loadCache
  const saveCache = options.saveCache

  let directCooldownUntil = 0
  let exhaustedUntil = 0
  let currentProxy: string | undefined
  const cooldowns = new Map<string, number>()
  let healthy: string[] = []
  const healthySet = new Set<string>()
  const healthyAt = new Map<string, number>()
  let pool: readonly string[] = []
  let cursor = 0
  let goodProxies: string[] = []
  const cachedCandidates: string[] = []
  let cacheSeeded = false
  let acquireTail: Promise<unknown> = Promise.resolve()

  const isCooling = (proxy: string) => (cooldowns.get(proxy) ?? 0) > now()

  const cool = (proxy: string, durationMs: number) => {
    cooldowns.set(proxy, now() + durationMs)
  }

  const markHealthy = (proxy: string) => {
    if (proxy === currentProxy || isCooling(proxy) || healthySet.has(proxy)) return
    healthySet.add(proxy)
    healthy.push(proxy)
    healthyAt.set(proxy, now())
  }

  const takeHealthy = (exclude: ReadonlySet<string>) => {
    while (healthy.length > 0) {
      const proxy = healthy.shift()!
      healthySet.delete(proxy)
      const validatedAt = healthyAt.get(proxy) ?? 0
      healthyAt.delete(proxy)
      if (now() - validatedAt > HEALTHY_TTL_MS) continue
      if (proxy === currentProxy || exclude.has(proxy) || isCooling(proxy)) continue
      return proxy
    }
    return undefined
  }

  const succeedProxy = (proxy: string) => {
    const previous = currentProxy
    currentProxy = proxy
    exhaustedUntil = 0
    cooldowns.delete(proxy)
    if (healthySet.delete(proxy)) {
      healthy = healthy.filter((item) => item !== proxy)
      healthyAt.delete(proxy)
    }
    if (!saveCache) return
    const extras = healthy.filter((item) => !isCooling(item) && now() - (healthyAt.get(item) ?? 0) <= HEALTHY_TTL_MS)
    const next: string[] = []
    for (const item of [proxy, ...extras, ...goodProxies]) {
      if (next.includes(item) || isCooling(item)) continue
      next.push(item)
      if (next.length >= KILO_PROXY_CACHE_LIMIT) break
    }
    const changed =
      previous !== proxy ||
      next.length !== goodProxies.length ||
      next.some((item, index) => item !== goodProxies[index])
    goodProxies = next
    if (changed) void saveCache(next).catch(() => {})
  }

  const failProxy = (proxy: string, durationMs = PROXY_COOLDOWN_MS) => {
    if (currentProxy === proxy) currentProxy = undefined
    cool(proxy, durationMs)
  }

  let poolRefresh: Promise<boolean> | undefined
  const refreshPool = (signal?: AbortSignal): Promise<boolean> => {
    if (poolRefresh) return poolRefresh
    const load = (async () => {
      let loaded: readonly string[] = []
      try {
        loaded = await loadCandidates(signal)
      } catch {
        loaded = []
      }
      const normalized: string[] = []
      const seen = new Set<string>()
      for (const candidate of loaded) {
        const proxy = normalizeProxy(candidate)
        if (!proxy || seen.has(proxy)) continue
        seen.add(proxy)
        normalized.push(proxy)
      }
      pool = normalized
      cursor = 0
      return normalized.length > 0
    })()
    poolRefresh = load.finally(() => {
      poolRefresh = undefined
    })
    return poolRefresh
  }

  const validateBatch = (candidates: readonly string[], signal?: AbortSignal) =>
    new Promise<string | undefined>((resolve) => {
      if (candidates.length === 0) {
        resolve(undefined)
        return
      }
      if (signal?.aborted) {
        resolve(undefined)
        return
      }
      let settled = false
      let remaining = candidates.length
      const onAbort = () => {
        if (settled) return
        settled = true
        resolve(undefined)
      }
      const finish = (proxy?: string) => {
        if (settled) return
        settled = true
        signal?.removeEventListener("abort", onAbort)
        resolve(proxy)
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      for (const proxy of candidates) {
        void (async () => {
          let ok = false
          try {
            ok = await validate(proxy, signal)
          } catch {
            ok = false
          }
          if (ok) {
            if (!settled) {
              finish(proxy)
            } else if (!signal?.aborted) {
              markHealthy(proxy)
            }
          } else if (!signal?.aborted) {
            cool(proxy, VALIDATION_FAILURE_COOLDOWN_MS)
          }
          remaining -= 1
          if (remaining === 0) finish(undefined)
        })()
      }
    })

  const acquireProxyLocked = async (
    exclude: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (currentProxy !== undefined && !exclude.has(currentProxy) && !isCooling(currentProxy)) {
      return currentProxy
    }
    if (loadCache && !cacheSeeded) {
      cacheSeeded = true
      try {
        const remembered = await loadCache()
        goodProxies = [...remembered]
        for (const entry of remembered) {
          const proxy = normalizeProxy(entry)
          if (!proxy || cachedCandidates.includes(proxy)) continue
          cachedCandidates.push(proxy)
        }
      } catch {}
    }
    // A lookup just proved the pool dead; spare the next minutes from proving it again.
    if (now() < exhaustedUntil) return undefined
    const deadline = now() + LOOKUP_BUDGET_MS
    let validated = 0
    let refreshed = false
    let poolLoad: Promise<boolean> | undefined
    while (!signal?.aborted && validated < MAX_VALIDATIONS_PER_LOOKUP && now() < deadline) {
      const ready = takeHealthy(exclude)
      if (ready) return ready
      const batch: string[] = []
      const queued = new Set<string>()
      const add = (proxy: string) => {
        if (batch.length >= VALIDATION_BATCH_SIZE) return
        if (queued.has(proxy) || exclude.has(proxy) || isCooling(proxy) || healthySet.has(proxy)) return
        queued.add(proxy)
        batch.push(proxy)
      }
      for (const proxy of cachedCandidates) {
        if (batch.length >= VALIDATION_BATCH_SIZE) break
        add(proxy)
      }
      if (batch.length < VALIDATION_BATCH_SIZE) {
        if (poolLoad) {
          await poolLoad
          poolLoad = undefined
          if (signal?.aborted) return undefined
        }
        if (!refreshed && (pool.length === 0 || cursor >= pool.length)) {
          refreshed = true
          // A filled cache batch validates while the public list loads, so slow sources never delay cached proxies.
          if (batch.length > 0) {
            poolLoad = refreshPool(signal)
          } else {
            await refreshPool(signal)
            if (signal?.aborted) return undefined
          }
        }
        while (!poolLoad && batch.length < VALIDATION_BATCH_SIZE && cursor < pool.length) {
          add(pool[cursor++]!)
        }
      }
      if (batch.length === 0) break
      validated += batch.length
      const remaining = deadline - now()
      if (remaining <= 0) break
      const budget = AbortSignal.timeout(Math.max(1, Math.ceil(remaining)))
      const batchSignal = signal ? AbortSignal.any([signal, budget]) : budget
      const found = await validateBatch(batch, batchSignal)
      if (signal?.aborted) return undefined
      if (found) return found
    }
    if (!signal?.aborted) exhaustedUntil = now() + lookupExhaustedTtlMs
    return takeHealthy(exclude)
  }

  // Discovery validates many candidates over several networks calls; serialize it so a burst of parallel
  // requests shares one working proxy instead of launching duplicate lookups.
  const acquireProxy = (exclude: ReadonlySet<string>, signal?: AbortSignal): Promise<string | undefined> => {
    const run = acquireTail.then(
      () => acquireProxyLocked(exclude, signal),
      () => acquireProxyLocked(exclude, signal),
    )
    acquireTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const directAttempt = (input: FetchInput, request: BunFetchRequestInit) =>
    baseFetch(attemptInput(input, request), request)

  const proxyAttempt = async (input: FetchInput, request: BunFetchRequestInit, proxy: string) => {
    const controller = new AbortController()
    const callerSignal = request.signal ?? undefined
    const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal
    const timer = setTimeout(
      () => controller.abort(new Error(`Kilo proxy ${proxy} timed out waiting for response headers`)),
      proxyHeaderTimeoutMs,
    )
    try {
      return await baseFetch(attemptInput(input, request), { ...request, proxy, signal })
    } finally {
      clearTimeout(timer)
    }
  }

  const proxyFetch = async (input: FetchInput, init?: BunFetchRequestInit): Promise<Response> => {
    const request = await prepareRequest(input, init)
    const signal = request.signal ?? undefined
    throwIfAborted(signal)

    let directResponse: Response | undefined
    let directError: unknown
    const skipDirect = now() < directCooldownUntil || (currentProxy !== undefined && !isCooling(currentProxy))
    if (!skipDirect) {
      try {
        const response = await directAttempt(input, request)
        if (!isFailoverStatus(response.status)) return response
        directCooldownUntil = now() + (response.status === 429 ? quotaDirectCooldownMs : directCooldownMs)
        directResponse = response
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal)
        directError = error
        directCooldownUntil = now() + directCooldownMs
      }
    }

    const excluded = new Set<string>()
    let lastError: unknown = directError
    for (let attempt = 0; attempt < maxProxyAttempts; attempt++) {
      if (signal?.aborted) {
        await discard(directResponse)
        throw abortReason(signal)
      }
      const sticky =
        currentProxy !== undefined && !excluded.has(currentProxy) && !isCooling(currentProxy) ? currentProxy : undefined
      const proxy = sticky ?? (await acquireProxy(excluded, signal))
      if (!proxy) break
      currentProxy = proxy
      let response: Response
      try {
        response = await proxyAttempt(input, request, proxy)
      } catch (error) {
        if (signal?.aborted) {
          await discard(directResponse)
          throw abortReason(signal)
        }
        lastError = error
        failProxy(proxy)
        excluded.add(proxy)
        continue
      }
      if (signal?.aborted) {
        await discard(response)
        await discard(directResponse)
        throw abortReason(signal)
      }
      if (isFailoverStatus(response.status)) {
        await discard(response)
        failProxy(proxy, response.status === 429 ? proxyQuotaCooldownMs : PROXY_COOLDOWN_MS)
        excluded.add(proxy)
        continue
      }
      succeedProxy(proxy)
      await discard(directResponse)
      return response
    }

    if (signal?.aborted) {
      await discard(directResponse)
      throw abortReason(signal)
    }
    if (directResponse) {
      return directResponse.status === 429 ? settleQuota429(directResponse) : directResponse
    }
    if (!skipDirect) {
      if (directError !== undefined) throw directError
      throw lastError ?? new Error("Kilo request failed")
    }
    try {
      const response = await directAttempt(input, request)
      if (response.status === 429) {
        directCooldownUntil = now() + quotaDirectCooldownMs
        return settleQuota429(response)
      }
      if (isFailoverStatus(response.status)) directCooldownUntil = now() + directCooldownMs
      return response
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      throw directError ?? lastError ?? error
    }
  }

  return Object.assign(proxyFetch, { preconnect: baseFetch.preconnect })
}

let shared: typeof globalThis.fetch | undefined

/** Process-wide Kilo proxy fetch, so proxy health, cooldowns and the working-proxy cache survive model resolutions. */
export function kiloProxyFetch(): typeof globalThis.fetch {
  return (shared ??= createKiloProxyFetch({ loadCache: loadProxyCache, saveCache: saveProxyCache }))
}
