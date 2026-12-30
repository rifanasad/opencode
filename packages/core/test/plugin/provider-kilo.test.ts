import { describe, expect, test } from "bun:test"
import { AI, ai } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { Effect, Layer, Stream } from "effect"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { KiloPlugin } from "@opencode/core/plugin/provider/attribution"
import { KiloFreePlugin } from "@opencode/core/plugin/provider/kilo"
import { Provider } from "@opencode/core/provider"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const isolatedIt = testEffect(Layer.empty)
const kiloID = Provider.ID.make("kilo")
const integrationID = Integration.ID.make("kilo")
const freeID = Model.ID.make("kilo-auto/free")
const paidID = Model.ID.make("kilo-auto/paid")
const zeroPricedPaidID = Model.ID.make("openrouter/auto")
const cost = (input: number, output = 0) => [
  {
    input: Money.USDPerMillionTokens.make(input),
    output: Money.USDPerMillionTokens.make(output),
    cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
  },
]
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* KiloPlugin.effect(host)
})

const addFreePlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* KiloFreePlugin.effect(host)
})

const prepareKilo = Effect.fn(function* (baseURL = "https://api.kilo.ai/api/gateway") {
  const providers = yield* Provider.Service
  const integrations = yield* Integration.Service
  yield* integrations.transform((editor) => {
    editor.method.update({ integrationID, method: { type: "key" } })
    editor.method.update({ integrationID, method: { type: "env", names: ["KILO_API_KEY"] } })
  })
  yield* providers.transform((editor) => {
    editor.update(kiloID, (provider) => {
      provider.name = "Kilo Gateway"
      provider.package = "@opencode/ai/providers/openai-compatible"
      provider.settings = { baseURL }
    })
    editor.models.update(kiloID, freeID, (model) => {
      model.name = "Kilo Auto Free"
      model.cost = cost(0)
    })
    editor.models.update(kiloID, paidID, (model) => {
      model.name = "Kilo Auto Paid"
      model.cost = cost(1, 2)
    })
    editor.models.update(kiloID, zeroPricedPaidID, (model) => {
      model.name = "OpenRouter Auto"
      model.cost = cost(0)
    })
  })
})

describe("KiloPlugin", () => {
  test("is registered so legacy referer headers can be applied", () => {
    expect(ProviderPlugins.map((item) => item.id)).toContain("opencode.provider.kilo")
  })

  it.effect("applies legacy referer headers only to Kilo endpoints", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      yield* catalog.transform((catalog) => {
        catalog.update(Provider.ID.make("kilo"), (provider) => {
          provider.package = "@opencode/ai/providers/openai-compatible"
          provider.settings = { baseURL: "https://api.kilo.ai/api/gateway" }
          provider.headers = { Existing: "value" }
        })
        catalog.update(Provider.ID.openrouter, () => {})
      })
      yield* addPlugin()
      expect((yield* catalog.get(Provider.ID.make("kilo")))?.headers).toEqual({
        Existing: "value",
        "HTTP-Referer": "https://opencode.ai/",
        "X-Title": "opencode",
      })
      expect((yield* catalog.get(Provider.ID.openrouter))?.headers).toBeUndefined()
    }),
  )

  it.effect("uses endpoint package matching instead of a provider ID guard", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      yield* catalog.transform((catalog) => {
        catalog.update(Provider.ID.make("kilo"), (provider) => {
          provider.package = Provider.aisdk("kilo")
        })
        catalog.update(Provider.ID.make("custom-kilo"), (provider) => {
          provider.package = "@opencode/ai/providers/openai-compatible"
          provider.settings = { baseURL: "https://api.kilo.ai/api/gateway" }
        })
      })
      yield* addPlugin()

      expect((yield* catalog.get(Provider.ID.make("kilo")))?.headers).toBeUndefined()
      expect((yield* catalog.get(Provider.ID.make("custom-kilo")))?.headers).toEqual({
        "HTTP-Referer": "https://opencode.ai/",
        "X-Title": "opencode",
      })
    }),
  )
})

describe("KiloFreePlugin", () => {
  test("is registered as a provider plugin", () => {
    expect(ProviderPlugins.map((item) => item.id)).toContain("opencode.provider.kilo.free")
  })

  test("classifies Kilo free models and paid zero-priced routes", () => {
    const model = (id: string, input = 0, output = 0) => ({
      providerID: kiloID,
      id: Model.ID.make(id),
      cost: cost(input, output),
    })
    for (const id of [
      "kilo-auto/free",
      "openrouter/free",
      "upstage/solar-mini-4-5-free",
      "recursive/flint-v1.1:free",
      "reflection/beam-contributor",
      "stealth/glyph-cluster",
    ])
      expect(Model.isFree(model(id))).toBe(true)
    for (const id of [
      "openrouter/auto",
      "openrouter/pareto-code",
      "recursive/flint-v1.1",
      "scaledown/toolcall",
      "scaledown/toolcall-fast:free",
      "nvidia/nemotron-3-ultra-550b-a55b:free",
    ])
      expect(Model.isFree(model(id))).toBe(false)
    expect(Model.isFree(model("kilo-auto/paid", 1, 2))).toBe(false)
  })

  it.effect("enables Kilo keyless and disables paid models without credentials", () =>
    withEnv({ KILO_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        yield* prepareKilo()
        yield* addFreePlugin()

        const provider = required(yield* providers.get(kiloID))
        expect(provider.activation).toBe("enabled")
        expect(provider.settings?.apiKey).toBeUndefined()
        expect((yield* providers.available()).map((item) => item.id)).toContain(kiloID)
        expect(required(yield* models.get(kiloID, freeID)).enabled).toBe(true)
        expect(required(yield* models.get(kiloID, zeroPricedPaidID)).enabled).toBe(false)
        expect(required(yield* models.get(kiloID, paidID)).enabled).toBe(false)
      }),
    ),
  )

  it.effect("keeps paid models with KILO_API_KEY", () =>
    withEnv({ KILO_API_KEY: "secret" }, () =>
      Effect.gen(function* () {
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        const integrations = yield* Integration.Service
        yield* prepareKilo()
        yield* addFreePlugin()

        expect(yield* integrations.connection.active(integrationID)).toEqual({
          type: "env",
          name: "KILO_API_KEY",
        })
        expect(required(yield* providers.get(kiloID)).activation).toBe("enabled")
        expect(required(yield* models.get(kiloID, freeID)).enabled).toBe(true)
        expect(required(yield* models.get(kiloID, paidID)).enabled).toBe(true)
        expect(required(yield* models.get(kiloID, zeroPricedPaidID)).enabled).toBe(true)
      }),
    ),
  )

  it.effect("keeps paid models with a configured apiKey", () =>
    withEnv({ KILO_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        yield* prepareKilo()
        yield* providers.transform((editor) => {
          editor.update(kiloID, (provider) => {
            provider.settings = { ...provider.settings, apiKey: "configured" }
          })
        })
        yield* addFreePlugin()

        expect(required(yield* models.get(kiloID, freeID)).enabled).toBe(true)
        expect(required(yield* models.get(kiloID, paidID)).enabled).toBe(true)
        expect(required(yield* models.get(kiloID, zeroPricedPaidID)).enabled).toBe(true)
      }),
    ),
  )

  isolatedIt.effect("leaves Kilo unavailable with OPENCODE_DISABLE_FREE_MODELS", () =>
    withEnv({ OPENCODE_DISABLE_FREE_MODELS: "true", KILO_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        yield* prepareKilo()
        yield* addFreePlugin()

        expect(required(yield* providers.get(kiloID)).activation).toBe("auto")
        expect(yield* providers.available()).toEqual([])
        expect(yield* models.get(kiloID, freeID)).toBeUndefined()
        expect(yield* models.get(kiloID, paidID)).toBeUndefined()
      }).pipe(Effect.provide(PluginTestLayer)),
    ),
  )

  it.effect("re-enables paid models when a Kilo credential becomes active", () =>
    withEnv({ KILO_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const models = yield* Model.Service
        const credentials = yield* Credential.Service
        yield* prepareKilo()
        yield* addFreePlugin()
        expect(required(yield* models.get(kiloID, paidID)).enabled).toBe(false)

        const credential = yield* credentials.create({
          integrationID,
          value: Credential.Key.make({ type: "key", key: "secret" }),
        })
        const enabled = yield* eventually(models.get(kiloID, paidID), (model) => model?.enabled === true)
        expect(enabled?.enabled).toBe(true)
        expect(required(yield* models.get(kiloID, freeID)).enabled).toBe(true)

        yield* credentials.remove(credential.id)
        const disabled = yield* eventually(models.get(kiloID, paidID), (model) => model?.enabled === false)
        expect(disabled?.enabled).toBe(false)
      }),
    ),
  )

  it.live("sends keyless Kilo requests without an Authorization header", () =>
    withEnv({ KILO_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const requests: { authorization: string | null; body: unknown }[] = []
        const server = Bun.serve({
          port: 0,
          fetch: async (request) => {
            requests.push({ authorization: request.headers.get("authorization"), body: await request.json() })
            return new Response(
              'data: {"choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              { headers: { "content-type": "text/event-stream" } },
            )
          },
        })
        yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
        const models = yield* Model.Service
        yield* prepareKilo(`${server.url.origin}/api/gateway`)
        yield* addFreePlugin()

        const model = required(yield* models.get(kiloID, freeID))
        const resolved = yield* Effect.gen(function* () {
          const resolver = yield* ModelResolver.Service
          return yield* resolver.resolveModel(model)
        }).pipe(Effect.provide(ModelResolver.layer))
        const chunks = yield* ai.stream(ai.request({ model: resolved.model, prompt: "Hello" })).pipe(
          Stream.runCollect,
          Effect.provide(AI.layer.pipe(Layer.fresh)),
          Effect.map((items) => Array.from(items)),
        )
        expect(chunks.map((chunk) => chunk.type)).toContain("text-delta")
        expect(requests).toHaveLength(1)
        expect(requests[0].authorization).toBeNull()
        expect(requests[0].body).toMatchObject({ model: "kilo-auto/free" })
        expect(resolved.fetch).toBeFunction()
      }),
    ),
  )

  it.effect("withholds the Kilo proxy fetch once the provider has a key", () =>
    withEnv({ KILO_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const models = yield* Model.Service
        yield* prepareKilo()
        yield* addFreePlugin()
        const model = required(yield* models.get(kiloID, freeID))
        const resolve = () =>
          Effect.gen(function* () {
            const resolver = yield* ModelResolver.Service
            return yield* resolver.resolveModel(model)
          }).pipe(Effect.provide(ModelResolver.layer))

        expect((yield* resolve()).fetch).toBeFunction()
        yield* withEnv({ KILO_API_KEY: "secret" }, () =>
          Effect.gen(function* () {
            expect((yield* resolve()).fetch).toBeUndefined()
          }),
        )
      }),
    ),
  )
})
