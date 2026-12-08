import { describe, expect, test } from "bun:test"
import {
  CooldownRegistry,
  DefaultRetryPolicy,
  abortableSleep,
  classifyError,
  classifyStatus,
  computeBackoff,
  decide,
  parseRetryAfter,
  withQuotaRetry,
  type RetryPolicy,
} from "./quota"

const policy: RetryPolicy = { ...DefaultRetryPolicy, baseDelayMs: 100, maxDelayMs: 1_000, jitter: 0 }

function response(status: number, headers: Record<string, string> = {}, body = ""): Response {
  return new Response(body, { status, headers })
}

describe("parseRetryAfter", () => {
  test("parses seconds", () => {
    expect(parseRetryAfter("120")).toBe(120_000)
    expect(parseRetryAfter("0")).toBe(0)
  })

  test("parses an HTTP date relative to now", () => {
    const now = Date.parse("2026-01-01T00:00:00Z")
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:01:00 GMT", now)).toBe(60_000)
    expect(parseRetryAfter("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0)
  })

  test("ignores invalid values", () => {
    expect(parseRetryAfter(null)).toBeUndefined()
    expect(parseRetryAfter("")).toBeUndefined()
    expect(parseRetryAfter("-5")).toBeUndefined()
    expect(parseRetryAfter("not a date")).toBeUndefined()
  })
})

describe("classifyStatus", () => {
  test("distinguishes rate limits from quota exhaustion", () => {
    expect(classifyStatus(429)).toBe("rate_limit")
    expect(classifyStatus(429, '{"error":"rate limit exceeded"}')).toBe("quota_exhausted")
    expect(classifyStatus(403, "monthly quota exhausted")).toBe("quota_exhausted")
    expect(classifyStatus(403, "invalid api key")).toBe("auth")
    expect(classifyStatus(401)).toBe("auth")
  })

  test("classifies transient and client errors", () => {
    expect(classifyStatus(408)).toBe("transient")
    expect(classifyStatus(500)).toBe("server")
    expect(classifyStatus(503)).toBe("server")
    expect(classifyStatus(400)).toBe("client")
    expect(classifyStatus(404)).toBe("client")
  })
})

describe("classifyError", () => {
  test("detects aborts and network codes", () => {
    const abort = new DOMException("Aborted", "AbortError")
    expect(classifyError(abort)).toBe("aborted")
    expect(classifyError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe("network")
    expect(classifyError(new TypeError("fetch failed"))).toBe("network")
  })
})

describe("computeBackoff", () => {
  test("grows exponentially and caps", () => {
    expect(computeBackoff(1, policy)).toBe(100)
    expect(computeBackoff(2, policy)).toBe(200)
    expect(computeBackoff(5, policy)).toBe(1_000)
    expect(computeBackoff(10, policy)).toBe(1_000)
  })

  test("jitter stays within bounds", () => {
    const jittered = { ...policy, jitter: 1 }
    expect(computeBackoff(3, jittered, () => 0)).toBe(0)
    expect(computeBackoff(3, jittered, () => 1)).toBe(400)
    expect(computeBackoff(3, jittered, () => 0.5)).toBe(200)
  })
})

describe("decide", () => {
  test("retries retryable statuses with backoff", () => {
    const decision = decide({ status: 503, attempt: 1, policy, now: 0, random: () => 0 })
    expect(decision.retry).toBe(true)
    expect(decision.kind).toBe("server")
    expect(decision.delayMs).toBe(100)
  })

  test("honours Retry-After", () => {
    const decision = decide({
      status: 429,
      headers: new Headers({ "retry-after": "7" }),
      attempt: 1,
      policy,
      now: 0,
    })
    expect(decision.retry).toBe(true)
    expect(decision.delayMs).toBe(7_000)
    expect(decision.resetAt).toBe(7_000)
  })

  test("refuses a wait above the configured limit", () => {
    const decision = decide({
      status: 429,
      headers: new Headers({ "retry-after": "3600" }),
      attempt: 1,
      policy,
      now: 0,
    })
    expect(decision.retry).toBe(false)
    expect(decision.resetAt).toBe(3_600_000)
  })

  test("does not retry auth or client errors", () => {
    expect(decide({ status: 401, attempt: 1, policy }).retry).toBe(false)
    expect(decide({ status: 400, attempt: 1, policy }).retry).toBe(false)
    expect(decide({ status: 403, body: "invalid key", attempt: 1, policy }).retry).toBe(false)
  })

  test("stops at the retry budget", () => {
    const decision = decide({ status: 429, attempt: 4, policy })
    expect(decision.retry).toBe(false)
    expect(decision.reason).toContain("exhausted")
  })

  test("does not retry non-idempotent network failures", () => {
    const decision = decide({ error: new TypeError("fetch failed"), attempt: 1, policy, idempotent: false })
    expect(decision.retry).toBe(false)
  })

  test("honours an existing cooldown", () => {
    const decision = decide({ status: 429, attempt: 1, policy, now: 1_000, cooldownUntil: 4_000 })
    expect(decision.retry).toBe(true)
    expect(decision.delayMs).toBe(3_000)
  })
})

describe("CooldownRegistry", () => {
  test("stores the furthest cooldown per provider/account", () => {
    const registry = new CooldownRegistry()
    const base = Date.now()
    registry.set({ provider: "openai", account: "a" }, base + 5_000)
    registry.set({ provider: "openai", account: "a" }, base + 3_000)
    expect(registry.until({ provider: "openai", account: "a" })).toBe(base + 5_000)
    expect(registry.until({ provider: "openai", account: "b" })).toBeUndefined()
    expect(registry.snapshot(base + 1_000)).toEqual([
      { provider: "openai", account: "a", until: base + 5_000, remainingMs: 4_000 },
    ])
    registry.clear({ provider: "openai", account: "a" })
    expect(registry.until({ provider: "openai", account: "a" })).toBeUndefined()
  })
})

describe("withQuotaRetry", () => {
  test("retries a 429 and returns the successful response", async () => {
    const waits: number[] = []
    let calls = 0
    const outcome = await withQuotaRetry({
      provider: "test",
      policy,
      run: async () => {
        calls++
        return calls === 1 ? response(429, { "retry-after": "1" }) : response(200, {}, "ok")
      },
      sleep: async (ms) => {
        waits.push(ms)
      },
    })
    expect(calls).toBe(2)
    expect(waits).toEqual([1_000])
    expect(outcome.type).toBe("response")
    if (outcome.type === "response") {
      expect(outcome.response.status).toBe(200)
      expect(await outcome.response.text()).toBe("ok")
    }
  })

  test("does not consume the final response body", async () => {
    const outcome = await withQuotaRetry({
      provider: "test",
      policy,
      run: async () => response(400, {}, '{"error":"bad request"}'),
    })
    expect(outcome.type).toBe("response")
    if (outcome.type === "response") expect(await outcome.response.text()).toContain("bad request")
  })

  test("retries idempotent network errors", async () => {
    let calls = 0
    const outcome = await withQuotaRetry({
      provider: "test",
      policy,
      idempotent: true,
      run: async () => {
        calls++
        if (calls === 1) throw Object.assign(new Error("reset"), { code: "ECONNRESET" })
        return response(200)
      },
      sleep: async () => {},
    })
    expect(calls).toBe(2)
    expect(outcome.type).toBe("response")
  })

  test("stops after the retry budget", async () => {
    let calls = 0
    const outcome = await withQuotaRetry({
      provider: "test",
      policy: { ...policy, maxAttempts: 3 },
      run: async () => {
        calls++
        return response(503)
      },
      sleep: async () => {},
    })
    expect(calls).toBe(3)
    expect(outcome.type).toBe("response")
    if (outcome.type === "response") expect(outcome.response.status).toBe(503)
    expect(outcome.decisions).toHaveLength(3)
    expect(outcome.decisions.at(-1)?.retry).toBe(false)
  })

  test("records a cooldown when the provider supplies a reset", async () => {
    const cooldowns = new CooldownRegistry()
    const before = Date.now()
    const outcome = await withQuotaRetry({
      provider: "test",
      policy,
      cooldowns,
      run: async () => response(429, { "retry-after": "30" }),
      sleep: async () => {},
    })
    expect(outcome.type).toBe("response")
    expect(cooldowns.until({ provider: "test" })).toBeGreaterThanOrEqual(before + 30_000)
  })

  test("cancels a pending wait", async () => {
    const controller = new AbortController()
    const pending = withQuotaRetry({
      provider: "test",
      policy,
      signal: controller.signal,
      run: async () => response(429, { "retry-after": "60" }),
    })
    controller.abort(new DOMException("Aborted", "AbortError"))
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })
})

describe("abortableSleep", () => {
  test("resolves after the delay", async () => {
    const start = Date.now()
    await abortableSleep(10)
    expect(Date.now() - start).toBeGreaterThanOrEqual(5)
  })

  test("rejects immediately when already aborted", async () => {
    const controller = new AbortController()
    controller.abort(new DOMException("Aborted", "AbortError"))
    await expect(abortableSleep(1_000, controller.signal)).rejects.toMatchObject({ name: "AbortError" })
  })
})
