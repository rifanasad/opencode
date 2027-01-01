import path from "path"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import {
  KILO_PROXY_USER_AGENT,
  loadConfiguredCandidates,
  loadDefaultCandidates,
  normalizeConfiguredProxy,
  normalizeProxy,
} from "./kilo-proxy-sources.js"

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
const CACHE_LOAD_TIMEOUT_MS = 500
const PROXY_HEADER_TIMEOUT_MS = 10_000
const PROXY_UPLOAD_BYTES_PER_SECOND = 64 * 1024
const PRIORITY_PROXY_UPLOAD_BYTES_PER_SECOND = 32 * 1024
const MAX_PROXY_HEADER_TIMEOUT_MS = 180_000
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
const KILO_QUOTA_TEXT = /PROMOTION_MODEL_LIMIT_REACHED|Sign up for free to continue|free-tier quota for this IP is exhausted/i
// Kilo's upstream model provider throttling is not tied to the exit IP, so rotating proxies cannot fix it.
const UPSTREAM_RATE_LIMIT_TEXT = /temporarily rate-limited upstream|"message"\s*:\s*"Provider returned error"/i
const KILO_PROXY_UNAVAILABLE_CODE = "KILO_PROXY_UNAVAILABLE"
const KILO_PROXY_UNAVAILABLE_MESSAGE =
  "Kilo could not be reached through the direct connection or any proxy. Try again shortly or choose a non-Kilo model."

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
  /** Upload throughput assumed when extending the header timeout for large request bodies. */
  readonly proxyUploadBytesPerSecond?: number
  /** Upper bound for the adaptive proxy header timeout. */
  readonly maxProxyHeaderTimeoutMs?: number
  /** Operator-configured proxies tried before cached/public discovery; defaults to `KILO_PROXY_URLS`. */
  readonly loadPriority?: () => readonly string[] | Promise<readonly string[]>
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

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(undefined)
    }, ms)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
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

const BODY_CHECK_TIMEOUT_MS = 500
const BODY_CHECK_MAX_BYTES = 64 * 1024

/** Reads a bounded prefix of a cloned body so a stalled error stream cannot block failover. */
async function readResponsePrefix(response: Response): Promise<string> {
  const reader = response.clone().body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder()
  let text = ""
  const reading = (async () => {
    try {
      while (text.length < BODY_CHECK_MAX_BYTES) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) text += decoder.decode(value, { stream: true })
      }
    } catch {}
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      void reader.cancel().catch(() => {})
      resolve(true)
    }, BODY_CHECK_TIMEOUT_MS)
    void reading.then(() => resolve(false))
  })
  if (timer !== undefined) clearTimeout(timer)
  if (timedOut) return ""
  void reader.cancel().catch(() => {})
  return text
}

async function bodyMatches(response: Response, pattern: RegExp): Promise<boolean> {
  return pattern.test(await readResponsePrefix(response))
}

async function isQuota429(response: Response): Promise<boolean> {
  if (response.status !== 429) return false
  // Read a clone so a non-quota 429 keeps its original body intact for the caller.
  return bodyMatches(response, KILO_QUOTA_TEXT)
}

async function isUpstreamRateLimit429(response: Response): Promise<boolean> {
  if (response.status !== 429) return false
  return bodyMatches(response, UPSTREAM_RATE_LIMIT_TEXT)
}

function isFailoverStatus(status: number) {
  return status >= 500 || FAILOVER_STATUSES.has(status)
}

function proxyUnavailableResponse() {
  const body = JSON.stringify({
    error: { code: KILO_PROXY_UNAVAILABLE_CODE, message: KILO_PROXY_UNAVAILABLE_MESSAGE },
    message: KILO_PROXY_UNAVAILABLE_MESSAGE,
  })
  return new Response(body, {
    status: 503,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  })
}

/** Large requests spend longer uploading through a proxy, so the header wait grows with the body instead of aborting healthy slow links. */
export function proxyHeaderTimeoutMsForBody(
  baseMs: number,
  bodyBytes: number,
  uploadBytesPerSecond = PROXY_UPLOAD_BYTES_PER_SECOND,
  maxMs = MAX_PROXY_HEADER_TIMEOUT_MS,
): number {
  const cap = Math.max(baseMs, maxMs)
  if (bodyBytes <= 0 || uploadBytesPerSecond <= 0) return Math.min(baseMs, cap)
  const transferMs = Math.ceil((bodyBytes / uploadBytesPerSecond) * 1000)
  return Math.min(baseMs + transferMs, cap)
}

function bodyByteLength(body: unknown): number {
  if (typeof body === "string") return Buffer.byteLength(body)
  if (body instanceof ArrayBuffer) return body.byteLength
  if (ArrayBuffer.isView(body)) return body.byteLength
  if (typeof Blob !== "undefined" && body instanceof Blob) return body.size
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return Buffer.byteLength(body.toString())
  return 0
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
  const proxyUploadBytesPerSecond = options.proxyUploadBytesPerSecond ?? PROXY_UPLOAD_BYTES_PER_SECOND
  const maxProxyHeaderTimeoutMs = options.maxProxyHeaderTimeoutMs ?? MAX_PROXY_HEADER_TIMEOUT_MS
  const loadPriority = options.loadPriority ?? (() => [])
  const directCooldownMs = options.directCooldownMs ?? DIRECT_COOLDOWN_MS
  const quotaDirectCooldownMs = options.quotaDirectCooldownMs ?? QUOTA_DIRECT_COOLDOWN_MS
  const proxyQuotaCooldownMs = options.proxyQuotaCooldownMs ?? PROXY_QUOTA_COOLDOWN_MS
  const lookupExhaustedTtlMs = options.lookupExhaustedTtlMs ?? LOOKUP_EXHAUSTED_TTL_MS
  const loadCache = options.loadCache
  const saveCache = options.saveCache

  let directCooldownUntil = 0
  let directCooldownQuota = false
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
  let priorityPool: string[] = []
  let priorityLoaded = false
  let priorityLoading: Promise<void> | undefined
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
    // Only public-style proxies belong in the disk cache; configured proxies (e.g. local Tor) are ephemeral.
    if (normalizeProxy(proxy) === undefined) return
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

  const validateBatch = (candidates: readonly string[], signal: AbortSignal | undefined, timeoutMs: number) =>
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
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => finish(undefined)
      const finish = (proxy?: string) => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        resolve(proxy)
      }
      timer = setTimeout(() => finish(undefined), Math.max(1, timeoutMs))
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

  const ensurePriority = async (): Promise<void> => {
    if (priorityLoaded) return
    if (!priorityLoading) {
      priorityLoading = (async () => {
        try {
          const loaded = (await withTimeout(Promise.resolve(loadPriority()), CACHE_LOAD_TIMEOUT_MS)) ?? []
          const seen = new Set<string>()
          const next: string[] = []
          for (const entry of loaded) {
            const proxy = normalizeConfiguredProxy(entry)
            if (!proxy || seen.has(proxy)) continue
            seen.add(proxy)
            next.push(proxy)
          }
          priorityPool = next
        } catch {
          priorityPool = []
        } finally {
          priorityLoaded = true
        }
      })().finally(() => {
        priorityLoading = undefined
      })
    }
    await priorityLoading
  }

  const takePriority = (exclude: ReadonlySet<string>) => {
    for (const proxy of priorityPool) {
      if (exclude.has(proxy) || isCooling(proxy)) continue
      return proxy
    }
    return undefined
  }

  const acquireProxyLocked = async (
    exclude: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<string | undefined> => {
    if (currentProxy !== undefined && !exclude.has(currentProxy) && !isCooling(currentProxy)) {
      return currentProxy
    }
    await ensurePriority()
    const configured = takePriority(exclude)
    if (configured) return configured
    if (loadCache && !cacheSeeded) {
      cacheSeeded = true
      try {
        const remembered = (await withTimeout(loadCache(), CACHE_LOAD_TIMEOUT_MS)) ?? []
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
    const deadlineAt = now() + LOOKUP_BUDGET_MS
    const deadline = new AbortController()
    const cancelValidation = new AbortController()
    const deadlineTimer = setTimeout(() => deadline.abort(), LOOKUP_BUDGET_MS)
    const onParentAbort = () => deadline.abort()
    if (signal?.aborted) deadline.abort()
    else signal?.addEventListener("abort", onParentAbort, { once: true })
    const poolSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
    const validationSignal = signal
      ? AbortSignal.any([signal, deadline.signal, cancelValidation.signal])
      : AbortSignal.any([deadline.signal, cancelValidation.signal])
    const onCleanup = () => {
      signal?.removeEventListener("abort", onParentAbort)
      clearTimeout(deadlineTimer)
      cancelValidation.abort()
      deadline.abort()
    }
    try {
      if (validationSignal.aborted) return undefined
      let validated = 0
      let refreshed = false
      let poolLoad: Promise<boolean> | undefined
      const ensurePool = () => {
        if (poolLoad) return poolLoad
        if (!refreshed && (pool.length === 0 || cursor >= pool.length)) {
          refreshed = true
          poolLoad = refreshPool(poolSignal)
          return poolLoad
        }
        return Promise.resolve(pool.length > 0)
      }
      const runBatch = (candidates: readonly string[]) => {
        if (candidates.length === 0) return Promise.resolve<string | undefined>(undefined)
        const remainingBudget = deadlineAt - now()
        if (remainingBudget <= 0) return Promise.resolve(undefined)
        validated += candidates.length
        return validateBatch(
          candidates,
          validationSignal,
          Math.min(VALIDATION_TIMEOUT_MS, Math.max(1, Math.ceil(remainingBudget))),
        ).catch(() => undefined)
      }
      const waitForWorking = (tasks: readonly Promise<string | undefined>[]) =>
        new Promise<string | undefined>((resolve) => {
          if (tasks.length === 0) {
            resolve(undefined)
            return
          }
          let settled = false
          let remaining = tasks.length
          const onDeadline = () => finish(undefined)
          const finish = (proxy?: string) => {
            if (settled) return
            settled = true
            deadline.signal.removeEventListener("abort", onDeadline)
            resolve(proxy)
          }
          if (deadline.signal.aborted) {
            finish(undefined)
            return
          }
          deadline.signal.addEventListener("abort", onDeadline, { once: true })
          for (const task of tasks) {
            void task.then(
              (proxy) => {
                if (proxy) finish(proxy)
                else if (--remaining === 0) finish(undefined)
              },
              () => {
                if (--remaining === 0) finish(undefined)
              },
            )
          }
        })

      while (
        !validationSignal.aborted &&
        validated < MAX_VALIDATIONS_PER_LOOKUP &&
        now() < deadlineAt
      ) {
        const ready = takeHealthy(exclude)
        if (ready) return ready
        const queued = new Set<string>()
        const cacheBatch: string[] = []
        const cacheCapacity = Math.min(VALIDATION_BATCH_SIZE, MAX_VALIDATIONS_PER_LOOKUP - validated)
        for (const proxy of cachedCandidates) {
          if (cacheBatch.length >= cacheCapacity) break
          if (queued.has(proxy) || exclude.has(proxy) || isCooling(proxy) || healthySet.has(proxy)) continue
          queued.add(proxy)
          cacheBatch.push(proxy)
        }
        const cacheTask = runBatch(cacheBatch)
        const poolPromise = ensurePool()
        let poolLaunched = false
        const poolTask = poolPromise
          .then((ok) => {
            if (!ok || validationSignal.aborted) return undefined
            const capacity = Math.min(VALIDATION_BATCH_SIZE, MAX_VALIDATIONS_PER_LOOKUP - validated)
            if (capacity <= 0) return undefined
            const poolBatch: string[] = []
            while (poolBatch.length < capacity && cursor < pool.length) {
              const proxy = pool[cursor++]!
              if (queued.has(proxy) || exclude.has(proxy) || isCooling(proxy) || healthySet.has(proxy)) continue
              queued.add(proxy)
              poolBatch.push(proxy)
            }
            if (poolBatch.length === 0) return undefined
            poolLaunched = true
            return runBatch(poolBatch)
          })
          .catch(() => undefined)
        const tasks: Promise<string | undefined>[] = [poolTask]
        if (cacheBatch.length > 0) tasks.push(cacheTask)
        const found = await waitForWorking(tasks)
        if (found) {
          cancelValidation.abort()
          return found
        }
        if (validationSignal.aborted) return undefined
        if (cacheBatch.length === 0 && !poolLaunched) break
      }
      if (!signal?.aborted) exhaustedUntil = now() + lookupExhaustedTtlMs
      return takeHealthy(exclude)
    } finally {
      onCleanup()
    }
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

  const proxyAttempt = async (
    input: FetchInput,
    request: BunFetchRequestInit,
    proxy: string,
    bodyBytes: number,
    uploadBytesPerSecond: number,
  ) => {
    const controller = new AbortController()
    const callerSignal = request.signal ?? undefined
    const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal
    const timeoutMs = proxyHeaderTimeoutMsForBody(
      proxyHeaderTimeoutMs,
      bodyBytes,
      uploadBytesPerSecond,
      maxProxyHeaderTimeoutMs,
    )
    const timer = setTimeout(
      () => controller.abort(new Error(`Kilo proxy ${proxy} timed out waiting for response headers`)),
      timeoutMs,
    )
    try {
      return await baseFetch(attemptInput(input, request), { ...request, proxy, signal })
    } finally {
      clearTimeout(timer)
    }
  }

  const proxyFetch = async (input: FetchInput, init?: BunFetchRequestInit): Promise<Response> => {
    const request = await prepareRequest(input, init)
    const bodyBytes = bodyByteLength(request.body)
    const signal = request.signal ?? undefined
    throwIfAborted(signal)

    let directResponse: Response | undefined
    let directError: unknown
    const skipDirect = now() < directCooldownUntil || (currentProxy !== undefined && !isCooling(currentProxy))
    if (!skipDirect) {
      try {
        const response = await directAttempt(input, request)
        if (!isFailoverStatus(response.status)) return response
        if (response.status === 429) {
          directCooldownQuota = await isQuota429(response)
          directCooldownUntil = now() + (directCooldownQuota ? quotaDirectCooldownMs : directCooldownMs)
        } else {
          directCooldownQuota = false
          directCooldownUntil = now() + directCooldownMs
        }
        directResponse = response
      } catch (error) {
        if (signal?.aborted) throw abortReason(signal)
        directError = error
        directCooldownQuota = false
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
        const uploadBytesPerSecond = priorityPool.includes(proxy)
          ? PRIORITY_PROXY_UPLOAD_BYTES_PER_SECOND
          : proxyUploadBytesPerSecond
        response = await proxyAttempt(input, request, proxy, bodyBytes, uploadBytesPerSecond)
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
      if (response.status === 429 && (await isUpstreamRateLimit429(response))) {
        succeedProxy(proxy)
        await discard(directResponse)
        return response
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
      if (await isQuota429(directResponse)) {
        await discard(directResponse)
        return proxyUnavailableResponse()
      }
      return directResponse
    }
    if (!skipDirect) {
      if (directError !== undefined) throw directError
      throw lastError ?? new Error("Kilo request failed")
    }
    if (now() < directCooldownUntil) {
      if (directCooldownQuota) return proxyUnavailableResponse()
      throw lastError ?? new Error("Kilo request failed")
    }
    try {
      const response = await directAttempt(input, request)
      if (response.status === 429) {
        directCooldownQuota = await isQuota429(response)
        directCooldownUntil = now() + (directCooldownQuota ? quotaDirectCooldownMs : directCooldownMs)
        if (directCooldownQuota) {
          await discard(response)
          return proxyUnavailableResponse()
        }
        return response
      }
      if (isFailoverStatus(response.status)) {
        directCooldownQuota = false
        directCooldownUntil = now() + directCooldownMs
      }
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
  return (shared ??= createKiloProxyFetch({
    loadCache: loadProxyCache,
    saveCache: saveProxyCache,
    loadPriority: () => loadConfiguredCandidates(),
  }))
}
