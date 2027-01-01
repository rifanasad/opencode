import { describe, expect, test } from "bun:test"
import { AIError, HttpContext } from "@opencode/ai/effect"
import { ModelRetry } from "@opencode/core/model-retry"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { SessionStore } from "@opencode/core/session/store"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Clock, Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new AIError.Timeout({ message: "Timed out", operation: "request" }),
})
const internal = new AIError({ reason: new AIError.Provider({ problem: "internal", message: "internal" }) })
const dnsFailure = new AIError({
  reason: new AIError.Network({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new AIError.Network({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})
const certificate = new AIError({
  reason: new AIError.Network({
    message: "DEPTH_ZERO_SELF_SIGNED_CERT: self signed certificate",
    transport: "http",
    operation: "request",
    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
  }),
})
const refusedRateLimit = new AIError({
  reason: new AIError.RateLimit({
    message: "Quota exhausted",
    http: new HttpContext({
      url: "https://api.kilo.ai/api/gateway/chat/completions",
      status: 429,
      headers: { "x-should-retry": "false" },
    }),
  }),
})

const kiloQuota = new AIError({
  reason: new AIError.QuotaExceeded({
    message: "Kilo free-tier quota for this IP is exhausted (anonymous allowance, shared and reset hourly).",
    body: JSON.stringify({
      error: {
        code: "PROMOTION_MODEL_LIMIT_REACHED",
        message: "Sign up for free to continue and explore 500 other models.",
      },
      error_type: "rate_limit_exceeded",
    }),
    http: new HttpContext({
      url: "https://api.kilo.ai/api/gateway/chat/completions",
      status: 429,
      headers: { "x-should-retry": "false" },
    }),
  }),
})

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: cause.isRetryable,
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("stops retrying transport timeouts after three attempts", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 4)).toEqual([true, true, true, false])
    }),
  )

  it.effect("keeps the general allowance for other transient failures", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("keeps retrying an unreachable host for an hour with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const started = yield* Clock.currentTimeMillis
      const delays: number[] = []
      while (true) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) break
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      const waited = (yield* Clock.currentTimeMillis) - started
      expect(delays.length).toBeGreaterThan(100)
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
      expect(waited).toBeGreaterThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW))
      expect(waited).toBeLessThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW) + 30_000)
    }),
  )

  it.effect("lets maxRetries raise the general and timeout retry caps", () =>
    Effect.gen(function* () {
      const general = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const generalResults: boolean[] = []
      for (let i = 0; i < 13; i++)
        generalResults.push((yield* general({ ...input(internal), maxRetries: 12 })).retry)
      expect(generalResults).toEqual([...Array(12).fill(true), false])

      const timeoutPolicy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const timeoutResults: boolean[] = []
      for (let i = 0; i < 5; i++)
        timeoutResults.push((yield* timeoutPolicy({ ...input(timeout), maxRetries: 4 })).retry)
      expect(timeoutResults).toEqual([...Array(4).fill(true), false])
    }),
  )

  it.effect("does not retry a rate limit when the provider says not to", () =>
    Effect.gen(function* () {
      expect(refusedRateLimit.isRetryable).toBe(false)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect((yield* policy(input(refusedRateLimit))).retry).toBe(false)
    }),
  )

  it.effect("rejects a retry hook override for a non-retryable quota failure without a model switch", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const decision = yield* policy({
        ...input(kiloQuota),
        retry: false,
        hook: (event) =>
          Effect.sync(() => {
            event.decision = { retry: true, delay: 50 }
          }),
      })
      expect(decision).toEqual({ retry: false })
    }),
  )

  it.effect("rejects a quota retry hook override when the session model is unchanged", () =>
    Effect.gen(function* () {
      const sessionID = SessionSchema.ID.make("ses_retry")
      const model = input(kiloQuota).model
      const store = {
        get: () => Effect.succeed({ id: sessionID, model }),
      } as unknown as SessionStore.Interface
      const decision = yield* SessionRunnerRetry.policy(sessionID).pipe(
        Effect.provideService(SessionStore.Service, store),
        Effect.flatMap((policy) =>
          policy({
            ...input(kiloQuota),
            retry: false,
            hook: (event) =>
              Effect.sync(() => {
                event.decision = { retry: true, delay: 50 }
              }),
          }),
        ),
      )
      expect(decision).toEqual({ retry: false })
    }),
  )

  it.effect("accepts a quota retry hook override when the hook switches the session model", () =>
    Effect.gen(function* () {
      const sessionID = SessionSchema.ID.make("ses_retry")
      const original = input(kiloQuota).model
      let current: Model.Ref | undefined = original
      const store = {
        get: () => Effect.succeed({ id: sessionID, model: current }),
      } as unknown as SessionStore.Interface
      const decision = yield* SessionRunnerRetry.policy(sessionID).pipe(
        Effect.provideService(SessionStore.Service, store),
        Effect.flatMap((policy) =>
          policy({
            ...input(kiloQuota),
            retry: false,
            hook: (event) =>
              Effect.sync(() => {
                current = Model.Ref.make({
                  id: Model.ID.make("replacement"),
                  providerID: Provider.ID.make("other"),
                })
                event.decision = { retry: true, delay: 50 }
              }),
          }),
        ),
      )
      expect(decision).toEqual({ retry: true, attempt: 2, delay: 50 })
    }),
  )

  it.effect("keeps a refused connection on the general allowance", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("doesn't retry a certificate failure even when the transport marks it retryable", () =>
    Effect.gen(function* () {
      expect(certificate.isRetryable).toBe(true)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect((yield* policy({ ...input(certificate), retry: true })).retry).toBe(false)
    }),
  )

  it.effect("doesn't spend the general allowance on an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      const results: boolean[] = []
      for (let i = 0; i < 11; i++) results.push((yield* policy(input(internal))).retry)
      expect(results).toEqual([...Array(10).fill(true), false])
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )

  it.effect("doesn't replay a call cut off after a successful response that said to retry", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Connection lost while reading the response: ECONNRESET",
          transport: "http",
          operation: "read",
          code: "ECONNRESET",
          http: new HttpContext({ url: "https://example.com", status: 200, headers: { "x-should-retry": "true" } }),
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })

  test("explains the stale trust store on a certificate failure", () => {
    expect(toSessionError(certificate).message).toContain("opencode service restart")
  })
})
