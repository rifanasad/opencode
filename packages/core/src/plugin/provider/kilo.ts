import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Stream } from "effect"
import { Integration } from "../../integration.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { configuredAPIKey } from "./configured.js"

const providerID = Provider.ID.make("kilo")
const integrationID = Integration.ID.make("kilo")

/**
 * Kilo's gateway serves its free-tier models without an account and rejects paid models until a key is set.
 * Without a key, enable the provider for the free tier and hide every model the gateway would reject.
 */
export const KiloFreePlugin = define({
  id: "opencode.provider.kilo.free",
  effect: Effect.fn(function* (ctx) {
    const disableFree = ["1", "true"].includes(process.env.OPENCODE_DISABLE_FREE_MODELS?.toLowerCase() ?? "")
    let connection: Effect.Success<ReturnType<typeof ctx.integration.connection.active>>
    const sync = Effect.fnUntraced(function* () {
      connection = yield* ctx.integration.connection.active(integrationID)
    })
    yield* sync()

    yield* ctx.provider.transform((providers) => {
      if (disableFree || !providers.get(providerID)) return
      providers.update(providerID, (provider) => {
        provider.activation = "enabled"
      })
    })

    yield* ctx.model.transform((models) => {
      const item = models.provider.get(providerID)
      if (!item) return
      const hasKey = Boolean(process.env.KILO_API_KEY || connection || configuredAPIKey(item.provider.settings))
      if (hasKey) return
      for (const model of item.models.values()) {
        if (Model.isFree(model)) continue
        models.update(providerID, model.id, (draft) => {
          draft.enabled = false
        })
      }
    })

    const reload = sync().pipe(
      Effect.andThen(Effect.all([ctx.provider.reload(), ctx.model.reload()], { discard: true })),
      Effect.catchCause((cause) => Effect.logWarning("failed to refresh Kilo keyless configuration", { cause })),
    )
    yield* ctx.event
      .subscribe({ types: ["config.updated", "credential.updated", "credential.switched", "integration.updated"] })
      .pipe(
        Stream.runForEach(() => reload),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
})
