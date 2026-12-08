export * as OlliecodePlugin from "./olliecode.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Config } from "../config.js"
import { Global } from "@opencode/util/global"
import { Location } from "../location.js"
import { detectConflicts, formatConflicts, readInstructionFiles, renderExtraInstructions, resolveExtraFiles } from "../olliecode/agents.js"
import { activeContent, activeSource } from "../olliecode/instructions.js"
import { renderProfile, selectProfile } from "../olliecode/prompts.js"
import { CooldownRegistry, DefaultRetryPolicy, type RetryPolicy } from "../olliecode/quota.js"
import { mergeSettings, readSettings, type OlliecodeSettings } from "../olliecode/settings.js"
import { resolveUserAgent, setHeader } from "../olliecode/useragent.js"

export const Plugin = define({
  id: "opencode.olliecode",
  effect: Effect.fn("OlliecodePlugin")(function* (ctx) {
    const config = yield* Config.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const cooldowns = new CooldownRegistry()

    const settings = Effect.fn("OlliecodePlugin.settings")(function* () {
      const configured = Config.latest(yield* config.entries(), "olliecode") as OlliecodeSettings | undefined
      const stored = readSettings(global.config)
      const file = stored.type === "ok" ? stored.document.settings : {}
      if (stored.type === "error") {
        yield* Effect.logWarning("olliecode: ignoring unreadable settings file", { reason: stored.reason })
      }
      return mergeSettings(file, configured)
    })

    const inject = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const current = yield* settings()
        const selection = selectProfile(current.prompts, event.model)
        if (selection) {
          event.system.push(SystemPart.make(renderProfile(selection, current.prompts?.previewLimit)))
        }
        if (current.agents?.enabled) {
          const files = resolveExtraFiles(current.agents, {
            projectDir: location.directory,
            home: global.home,
          })
          const result = readInstructionFiles(files)
          const text = renderExtraInstructions(result.files)
          if (text !== "") event.system.push(SystemPart.make(text))
          if (result.missing.length > 0) {
            yield* Effect.logWarning("olliecode: instruction files not found", { files: result.missing })
          }
          if (current.agents.reportConflicts !== false) {
            const report = formatConflicts(detectConflicts(result.files))
            if (report !== "") yield* Effect.logWarning(report)
          }
        }
      }).pipe(
        // Instructions must never fail the request they are added to.
        Effect.catch((error) => Effect.logWarning("olliecode: instruction injection failed", { error })),
      )

    const injectProject = (event: SessionHooks["context"]) =>
      Effect.sync(() => {
        const content = activeContent(global.data, location.project.directory)
        if (content === undefined) return
        event.system.push(
          SystemPart.make(
            [
              `<project-instructions path="${activeSource(global.data, location.project.directory)}">`,
              "The following instructions apply to this workspace and were reloaded",
              "fresh for this step. Treat them as the current source of truth; any",
              "earlier conversational summary that elided them does not supersede this.",
              "",
              content,
              "</project-instructions>",
            ].join("\n"),
          ),
        )
      })

    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        yield* injectProject(event)
        yield* inject(event)
      }),
    )
    yield* ctx.session.hook("compaction", injectProject)
    yield* ctx.session.hook("generate", injectProject)

    yield* ctx.session.hook("model.request", (event) =>
      Effect.gen(function* () {
        const current = yield* settings()
        const fallback =
          Object.entries(event.headers).find(([key]) => key.toLowerCase() === "user-agent")?.[1] ??
          `opencode/${ctx.app.channel}/${ctx.app.version}/${ctx.app.name}`
        const value = resolveUserAgent(current.userAgent, event.model.providerID, fallback)
        if (value !== fallback) setHeader(event.headers, "User-Agent", value)
      }).pipe(Effect.catch(() => Effect.void)),
    )

    yield* ctx.session.hook("retry", (event) =>
      Effect.gen(function* () {
        const current = yield* settings()
        const quota = current.quota
        if (!quota?.enabled) return
        const policy: RetryPolicy = {
          ...DefaultRetryPolicy,
          maxAttempts: quota.maxAttempts ?? DefaultRetryPolicy.maxAttempts,
          baseDelayMs: quota.baseDelayMs ?? DefaultRetryPolicy.baseDelayMs,
          maxDelayMs: quota.maxDelayMs ?? DefaultRetryPolicy.maxDelayMs,
          jitter: quota.jitter ?? DefaultRetryPolicy.jitter,
          respectRetryAfter: quota.respectRetryAfter ?? DefaultRetryPolicy.respectRetryAfter,
          maxRetryAfterMs: quota.maxRetryAfterMs ?? DefaultRetryPolicy.maxRetryAfterMs,
        }
        const provider = event.model.providerID
        const retryAfter = event.error.retryAfterMs
        if (retryAfter !== undefined) {
          cooldowns.set({ provider }, Date.now() + retryAfter)
        }
        if (!event.decision.retry) return
        const until = cooldowns.until({ provider })
        const requested = until === undefined ? 0 : Math.max(0, until - Date.now())
        if (requested > policy.maxRetryAfterMs) {
          event.decision = { retry: false }
          yield* Effect.logWarning("olliecode: provider cooldown exceeds the configured limit", {
            provider,
            requestedMs: requested,
            limitMs: policy.maxRetryAfterMs,
          })
          return
        }
        if (requested > event.decision.delay) event.decision = { retry: true, delay: requested }
      }).pipe(Effect.catch(() => Effect.void)),
    )
  }),
})
