import {
  KILO_PROXY_USER_AGENT,
  loadDefaultCandidates,
  normalizeProxy,
} from "./kilo-proxy-sources.js"

export const KILO_BASE_URL = "https://api.kilo.ai/api/gateway"
const KILO_MODELS_URL = `${KILO_BASE_URL}/models`

const DIRECT_COOLDOWN_MS = 60_000
const PROXY_COOLDOWN_MS = 5 * 60_000
const PROXY_LIMIT_COOLDOWN_MS = 10 * 60_000
const VALIDATION_FAILURE_COOLDOWN_MS = 10 * 60_000
const HEALTHY_TTL_MS = 5 * 60_000
const LOOKUP_BUDGET_MS = 30_000
const MAX_VALIDATIONS_PER_LOOKUP = 96
const VALIDATION_BATCH_SIZE = 24
const PROXY_HEADER_TIMEOUT_MS = 10_000
const DEFAULT_MAX_PROXY_ATTEMPTS = 6
const PROXY_FAILURE_STATUSES = new Set([407, 502, 504])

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
  readonly directCooldownMs?: number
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

async function validateProxy(
  fetchImpl: typeof globalThis.fetch,
  proxy: string,
  signal?: AbortSignal,
  timeoutMs = 4_000,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetchImpl(KILO_MODELS_URL, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": KILO_PROXY_USER_AGENT },
      proxy,
      signal: combined,
      timeout: false,
    })
    const healthy = response.status === 200
    await discard(response)
    return healthy
  } catch {
    return false
  }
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
 * Fetch for keyless Kilo requests. A direct 429 switches to validated public HTTP proxies, rotating on every
 * subsequent 429 or proxy failure, while keeping a working proxy sticky for later requests.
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

  let directCooldownUntil = 0
  let currentProxy: string | undefined
  const cooldowns = new Map<string, number>()
  let healthy: string[] = []
  const healthySet = new Set<string>()
  const healthyAt = new Map<string, number>()
  let pool: readonly string[] = []
  let cursor = 0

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
    currentProxy = proxy
    cooldowns.delete(proxy)
    if (healthySet.delete(proxy)) {
      healthy = healthy.filter((item) => item !== proxy)
      healthyAt.delete(proxy)
    }
  }

  const failProxy = (proxy: string, durationMs = PROXY_COOLDOWN_MS) => {
    if (currentProxy === proxy) currentProxy = undefined
    cool(proxy, durationMs)
  }

  const refreshPool = async (signal?: AbortSignal) => {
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
  }

  const validateBatch = (candidates: readonly string[], signal?: AbortSignal) =>
    new Promise<string | undefined>((resolve) => {
      if (candidates.length === 0) {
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
      if (signal?.aborted) {
        resolve(undefined)
        return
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
              settled = true
              signal?.removeEventListener("abort", onAbort)
              resolve(proxy)
            } else if (!signal?.aborted) {
              markHealthy(proxy)
            }
          } else if (!signal?.aborted) {
            cool(proxy, VALIDATION_FAILURE_COOLDOWN_MS)
          }
          remaining -= 1
          if (remaining === 0 && !settled) {
            settled = true
            signal?.removeEventListener("abort", onAbort)
            resolve(undefined)
          }
        })()
      }
    })

  const acquireProxy = async (
    exclude: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    const deadline = now() + LOOKUP_BUDGET_MS
    let validated = 0
    let refreshed = false
    while (!signal?.aborted && validated < MAX_VALIDATIONS_PER_LOOKUP && now() < deadline) {
      const cached = takeHealthy(exclude)
      if (cached) return cached
      if (pool.length === 0 || cursor >= pool.length) {
        if (refreshed) break
        refreshed = true
        if (!(await refreshPool(signal))) break
      }
      const batch: string[] = []
      while (
        cursor < pool.length &&
        batch.length < VALIDATION_BATCH_SIZE &&
        validated < MAX_VALIDATIONS_PER_LOOKUP
      ) {
        const proxy = pool[cursor++]!
        if (exclude.has(proxy) || isCooling(proxy) || healthySet.has(proxy)) continue
        batch.push(proxy)
        validated += 1
      }
      if (batch.length === 0) {
        if (cursor >= pool.length) break
        continue
      }
      const found = await validateBatch(batch, signal)
      if (signal?.aborted) return undefined
      if (found) return found
    }
    return takeHealthy(exclude)
  }

  const directAttempt = (input: FetchInput, request: BunFetchRequestInit) =>
    baseFetch(attemptInput(input, request), request)

  const proxyAttempt = async (
    input: FetchInput,
    request: BunFetchRequestInit,
    proxy: string,
  ) => {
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

  const proxyFetch = async (
    input: FetchInput,
    init?: BunFetchRequestInit,
  ): Promise<Response> => {
    const request = await prepareRequest(input, init)
    const signal = request.signal ?? undefined
    throwIfAborted(signal)

    let directResponse: Response | undefined
    let directError: unknown
    const skipDirect = now() < directCooldownUntil && currentProxy !== undefined
    if (!skipDirect) {
      try {
        const response = await directAttempt(input, request)
        if (response.status !== 429) return response
        directCooldownUntil = now() + directCooldownMs
        directResponse = response
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal)
        directError = error
        if (currentProxy === undefined) throw error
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
        currentProxy !== undefined && !excluded.has(currentProxy) && !isCooling(currentProxy)
          ? currentProxy
          : undefined
      const proxy = sticky ?? (await acquireProxy(excluded, signal))
      if (!proxy) break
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
      if (response.status === 429) {
        await discard(response)
        failProxy(proxy, PROXY_LIMIT_COOLDOWN_MS)
        excluded.add(proxy)
        continue
      }
      if (PROXY_FAILURE_STATUSES.has(response.status)) {
        await discard(response)
        failProxy(proxy)
        excluded.add(proxy)
        continue
      }
      succeedProxy(proxy)
      await discard(directResponse)
      return response
    }

    if (directResponse) return directResponse
    if (signal?.aborted) throw abortReason(signal)
    try {
      const response = await directAttempt(input, request)
      if (response.status === 429) directCooldownUntil = now() + directCooldownMs
      return response
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal)
      throw directError ?? lastError ?? error
    }
  }

  return Object.assign(proxyFetch, { preconnect: baseFetch.preconnect })
}

let shared: typeof globalThis.fetch | undefined

/** Process-wide Kilo proxy fetch, so proxy health and cooldowns survive across model resolutions. */
export function kiloProxyFetch(): typeof globalThis.fetch {
  return (shared ??= createKiloProxyFetch())
}
