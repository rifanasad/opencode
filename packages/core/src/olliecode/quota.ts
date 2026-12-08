/**
 * Provider-aware quota and retry management.
 *
 * This module is deliberately provider-agnostic: callers pass the HTTP status,
 * headers and error that the provider returned, and the module decides whether
 * a retry is safe, how long to wait, and which cooldown to record.
 *
 * It never rotates identities, accounts, user agents or network routes. A
 * quota error is handled by waiting (Retry-After / reset time / backoff) or by
 * surfacing the failure to the caller.
 */

export type FailureKind =
  | "rate_limit"
  | "quota_exhausted"
  | "transient"
  | "server"
  | "auth"
  | "client"
  | "network"
  | "aborted"

export interface RetryPolicy {
  /** Total attempts, including the first one. Must be >= 1. */
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
  /** 0 = no jitter, 1 = full jitter (delay uniformly in [0, computedDelay]). */
  jitter: number
  respectRetryAfter: boolean
  /** A Retry-After/reset further away than this is surfaced instead of awaited. */
  maxRetryAfterMs: number
}

export const DefaultRetryPolicy: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  jitter: 0.5,
  respectRetryAfter: true,
  maxRetryAfterMs: 5 * 60_000,
}

export interface RetryDecision {
  retry: boolean
  delayMs: number
  kind: FailureKind
  reason: string
  /** Absolute epoch millis when the provider says the quota resets, if known. */
  resetAt?: number
}

const QUOTA_HINTS = /quota|rate.?limit|too many requests|exceeded|insufficient|credit|billing|usage limit/i
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
])

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined
  const text = value.trim()
  if (text === "") return undefined
  if (/^\d+$/.test(text)) {
    const seconds = Number(text)
    if (!Number.isFinite(seconds) || seconds < 0) return undefined
    return seconds * 1000
  }
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return undefined
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return undefined
  return Math.max(0, at - now)
}

export function classifyStatus(status: number, body?: string): FailureKind {
  if (status === 401) return "auth"
  if (status === 403) {
    if (body && QUOTA_HINTS.test(body)) return "quota_exhausted"
    return "auth"
  }
  if (status === 429) {
    if (body && QUOTA_HINTS.test(body)) return "quota_exhausted"
    return "rate_limit"
  }
  if (RETRYABLE_STATUS.has(status)) {
    if (status >= 500) return "server"
    return "transient"
  }
  if (status >= 500) return "server"
  if (status >= 400) return "client"
  return "client"
}

export function classifyError(error: unknown): FailureKind {
  if (isAbortError(error)) return "aborted"
  const code = errorCode(error)
  if (code && NETWORK_CODES.has(code)) return "network"
  if (error instanceof TypeError) return "network"
  return "network"
}

export function isRetryable(kind: FailureKind): boolean {
  return kind === "rate_limit" || kind === "quota_exhausted" || kind === "transient" || kind === "server" || kind === "network"
}

export function computeBackoff(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exponent = Math.max(0, attempt - 1)
  const raw = policy.baseDelayMs * 2 ** exponent
  const capped = Math.min(policy.maxDelayMs, raw)
  const jitter = Math.min(1, Math.max(0, policy.jitter))
  if (jitter === 0) return Math.round(capped)
  return Math.round(capped * (1 - jitter + random() * jitter))
}

export interface DecideInput {
  /** HTTP status when a response was received. */
  status?: number
  headers?: Headers
  body?: string
  /** Thrown error when no response was received. */
  error?: unknown
  /** 1-based attempt that just failed. */
  attempt: number
  policy: RetryPolicy
  /** Network errors are only retried when the request is idempotent or never left the process. */
  idempotent?: boolean
  now?: number
  random?: () => number
  /** Absolute epoch millis from a previous decision for this provider/account. */
  cooldownUntil?: number
}

export function decide(input: DecideInput): RetryDecision {
  const now = input.now ?? Date.now()
  const policy = input.policy
  const exhausted = input.attempt >= policy.maxAttempts

  const kind =
    input.status === undefined ? classifyError(input.error) : classifyStatus(input.status, input.body)

  if (kind === "aborted") {
    return { retry: false, delayMs: 0, kind, reason: "request aborted" }
  }
  if (!isRetryable(kind)) {
    return { retry: false, delayMs: 0, kind, reason: `not retryable: ${kind}` }
  }
  if (kind === "network" && input.idempotent === false) {
    return { retry: false, delayMs: 0, kind, reason: "non-idempotent request may have reached the provider" }
  }
  if (exhausted) {
    return { retry: false, delayMs: 0, kind, reason: `retry budget exhausted after ${input.attempt} attempt(s)` }
  }

  let retryAfter: number | undefined
  let resetAt: number | undefined
  if (policy.respectRetryAfter) {
    retryAfter = parseRetryAfter(input.headers?.get("retry-after"), now)
    if (retryAfter !== undefined) resetAt = now + retryAfter
    else {
      const reset = parseResetHeader(input.headers, now)
      if (reset !== undefined) {
        retryAfter = Math.max(0, reset - now)
        resetAt = reset
      }
    }
  }

  const cooldownDelay = input.cooldownUntil !== undefined ? Math.max(0, input.cooldownUntil - now) : 0
  const providerDelay = retryAfter ?? 0
  const requested = Math.max(providerDelay, cooldownDelay)

  if (requested > policy.maxRetryAfterMs) {
    return {
      retry: false,
      delayMs: 0,
      kind,
      reason: `provider asked to wait ${Math.round(requested / 1000)}s, above the ${Math.round(policy.maxRetryAfterMs / 1000)}s limit`,
      resetAt,
    }
  }

  const delayMs = requested > 0 ? requested : computeBackoff(input.attempt, policy, input.random)
  return {
    retry: true,
    delayMs,
    kind,
    reason: requested > 0 ? "provider supplied a wait time" : `backoff after ${kind}`,
    resetAt,
  }
}

function parseResetHeader(headers: Headers | undefined, now: number): number | undefined {
  if (!headers) return undefined
  const candidates = ["x-ratelimit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens", "ratelimit-reset"]
  for (const name of candidates) {
    const value = headers.get(name)
    if (!value) continue
    const text = value.trim()
    if (/^\d+(\.\d+)?s$/.test(text)) return now + Number.parseFloat(text) * 1000
    if (/^\d+(\.\d+)?m\d+(\.\d+)?s$/.test(text)) {
      const match = /^(\d+(?:\.\d+)?)m(\d+(?:\.\d+)?)s$/.exec(text)!
      return now + (Number.parseFloat(match[1]) * 60 + Number.parseFloat(match[2])) * 1000
    }
    if (/^\d+$/.test(text)) {
      const number = Number(text)
      // Values this large are absolute epoch seconds; smaller ones are seconds from now.
      if (number > 1_000_000_000) return number * 1000
      return now + number * 1000
    }
    const parsed = Date.parse(text)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export interface CooldownKey {
  provider: string
  account?: string
}

export class CooldownRegistry {
  private readonly entries = new Map<string, number>()

  until(key: CooldownKey): number | undefined {
    const value = this.entries.get(this.key(key))
    if (value === undefined) return undefined
    if (value <= Date.now()) {
      this.entries.delete(this.key(key))
      return undefined
    }
    return value
  }

  set(key: CooldownKey, until: number): void {
    const current = this.entries.get(this.key(key))
    if (current === undefined || until > current) this.entries.set(this.key(key), until)
  }

  clear(key?: CooldownKey): void {
    if (!key) {
      this.entries.clear()
      return
    }
    this.entries.delete(this.key(key))
  }

  snapshot(now = Date.now()): Array<{ provider: string; account?: string; until: number; remainingMs: number }> {
    const result: Array<{ provider: string; account?: string; until: number; remainingMs: number }> = []
    for (const [key, until] of this.entries) {
      if (until <= now) continue
      const separator = key.indexOf("\u0000")
      const provider = separator === -1 ? key : key.slice(0, separator)
      const account = separator === -1 ? undefined : key.slice(separator + 1)
      result.push({ provider, account, until, remainingMs: until - now })
    }
    return result.sort((a, b) => a.until - b.until)
  }

  private key(key: CooldownKey): string {
    return key.account === undefined ? key.provider : `${key.provider}\u0000${key.account}`
  }
}

export interface RetryRunOptions {
  run: (attempt: number, signal: AbortSignal) => Promise<Response>
  policy?: RetryPolicy
  provider: string
  account?: string
  idempotent?: boolean
  signal?: AbortSignal
  cooldowns?: CooldownRegistry
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
  random?: () => number
  onRetry?: (info: { attempt: number; decision: RetryDecision }) => void
}

export type RetryOutcome =
  | { type: "response"; response: Response; attempts: number; decisions: RetryDecision[] }
  | { type: "error"; error: unknown; attempts: number; decisions: RetryDecision[] }

/**
 * Runs a request with quota-aware retries.
 *
 * Retries are only performed for 408/425/429/5xx responses and network errors
 * on idempotent requests. Every wait is cancellable through `signal`.
 */
export async function withQuotaRetry(options: RetryRunOptions): Promise<RetryOutcome> {
  const policy = options.policy ?? DefaultRetryPolicy
  const controller = new AbortController()
  const signal = options.signal
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const sleep = options.sleep ?? abortableSleep
  const now = options.now ?? Date.now
  const decisions: RetryDecision[] = []
  const cooldownKey = { provider: options.provider, account: options.account }
  let lastError: unknown

  try {
    for (let attempt = 1; attempt <= Math.max(1, policy.maxAttempts); attempt++) {
      if (controller.signal.aborted) throw abortError(controller.signal)
      let response: Response
      try {
        response = await options.run(attempt, controller.signal)
      } catch (error) {
        lastError = error
        const decision = decide({
          error,
          attempt,
          policy,
          idempotent: options.idempotent,
          now: now(),
          random: options.random,
          cooldownUntil: options.cooldowns?.until(cooldownKey),
        })
        decisions.push(decision)
        if (!decision.retry) return { type: "error", error, attempts: attempt, decisions }
        if (decision.resetAt !== undefined) options.cooldowns?.set(cooldownKey, decision.resetAt)
        options.onRetry?.({ attempt, decision })
        await sleep(decision.delayMs, controller.signal)
        continue
      }

      if (response.ok) return { type: "response", response, attempts: attempt, decisions }

      const body = await safeText(response.clone())
      const decision = decide({
        status: response.status,
        headers: response.headers,
        body,
        attempt,
        policy,
        now: now(),
        random: options.random,
        cooldownUntil: options.cooldowns?.until(cooldownKey),
      })
      decisions.push(decision)
      if (!decision.retry) return { type: "response", response, attempts: attempt, decisions }
      if (decision.resetAt !== undefined) options.cooldowns?.set(cooldownKey, decision.resetAt)
      options.onRetry?.({ attempt, decision })
      await sleep(decision.delayMs, controller.signal)
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }

  return { type: "error", error: lastError ?? new Error("retry loop ended without a result"), attempts: policy.maxAttempts, decisions }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError(signal!))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Aborted", "AbortError")
}

async function safeText(response: { text(): Promise<string> }): Promise<string | undefined> {
  try {
    const text = await response.text()
    return text.length > 20_000 ? text.slice(0, 20_000) : text
  } catch {
    return undefined
  }
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const name = (error as { name?: unknown }).name
  return name === "AbortError" || name === "TimeoutError"
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === "string") return direct
  const cause = (error as { cause?: unknown }).cause
  if (typeof cause === "object" && cause !== null) {
    const nested = (cause as { code?: unknown }).code
    if (typeof nested === "string") return nested
  }
  return undefined
}
