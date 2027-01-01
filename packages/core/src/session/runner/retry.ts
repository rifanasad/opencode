export * as SessionRunnerRetry from "./retry.js"

import { AIError } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { Clock, Duration, Effect, Option } from "effect"
import { Bus } from "../../bus.js"
import { ModelRetry } from "../../model-retry.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"
import { SessionStore } from "../store.js"

interface Input {
  readonly cause: AIError
  readonly error: SessionError.Error
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly retry: boolean
  readonly maxRetries?: number
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
}

const QUOTA_TYPES = new Set([
  "provider.quota",
  "provider.free-limit",
  "provider.go-limit",
  "provider.go-active",
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
])

const QUOTA_BODY =
  /PROMOTION_MODEL_LIMIT_REACHED|FreeLimitGoActiveError|FreeUsageLimitError|BudgetLimitError|GoUsageLimitError|CreditLimitExceeded|insufficient_quota|usage_not_included/i

const isQuotaFailure = (input: Input) =>
  input.cause.reason._tag === "QuotaExceeded" ||
  QUOTA_TYPES.has(input.error.type) ||
  input.error.status === 402 ||
  QUOTA_BODY.test(input.error.response?.body ?? "") ||
  /free-tier quota for this IP is exhausted/i.test(input.error.message)

const sameModel = (a: Model.Ref, b: Model.Ref | undefined) =>
  b !== undefined &&
  a.providerID === b.providerID &&
  a.id === b.id &&
  (a.variant ?? "default") === (b.variant ?? "default")

export const policy = (sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* ModelRetry.policy
    const store = Option.getOrUndefined(yield* Effect.serviceOption(SessionStore.Service))
    return (input: Input) =>
      Effect.gen(function* () {
        const next = yield* decide({ cause: input.cause, retry: input.retry, maxRetries: input.maxRetries })
        if (!next) return { retry: false as const }
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt: next.attempt,
          decision: next.retry ? { retry: true, delay: next.delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        if (!input.retry && isQuotaFailure(input)) {
          const session = store ? yield* store.get(sessionID) : undefined
          const switched = session?.model !== undefined && !sameModel(input.model, session.model)
          if (!switched) return { retry: false as const }
        }
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.ceil(event.decision.delay)
            : next.delay
        return { retry: true as const, attempt: next.attempt, delay: normalized }
      })
  })

export const make = (bus: Bus.Interface, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* policy(sessionID)
    const wait = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
    }) =>
      Effect.gen(function* () {
        const scheduled = yield* Clock.currentTimeMillis
        yield* bus.publish(SessionEvent.RetryScheduled, {
          sessionID,
          assistantMessageID: input.assistantMessageID,
          attempt: input.decision.attempt,
          at: scheduled + input.decision.delay,
          error: input.error,
        })
        const remaining = Math.max(0, scheduled + input.decision.delay - (yield* Clock.currentTimeMillis))
        yield* Effect.sleep(Duration.millis(remaining))
      })
    return { decide, wait }
  })
