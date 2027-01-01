import { describe, expect, test } from "bun:test"
import { createKiloProxyFetch, proxyHeaderTimeoutMsForBody } from "@opencode/core/kilo-proxy"
import { loadDefaultCandidates, normalizeProxy, parseProxyJson, parseProxyText } from "@opencode/core/kilo-proxy-sources"

const direct = "https://api.kilo.ai/api/gateway/chat/completions"
const proxy1 = "198.51.100.1:8080"
const proxy2 = "198.51.100.2:8080"
const proxyURL = (proxy: string) => `http://${proxy}`

interface Call {
  readonly url: string
  readonly proxy: string | undefined
  readonly body: unknown
  readonly method: string | undefined
}

function mockFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const impl: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      const call = {
        url,
        proxy: typeof init?.proxy === "string" ? init.proxy : undefined,
        body: init?.body,
        method: init?.method,
      }
      calls.push(call)
      return handler(call)
    },
    { preconnect: () => {} },
  )
  return { calls, fetch: impl }
}

const status = (code: number, body = "") => new Response(body, { status: code })

const quotaBody = JSON.stringify({
  error: {
    code: "PROMOTION_MODEL_LIMIT_REACHED",
    message: "Sign up for free to continue and explore 500 other models.",
  },
  error_type: "rate_limit_exceeded",
  message: "Sign up for free to continue and explore 500 other models.",
})
const quota429 = () =>
  new Response(quotaBody, {
    status: 429,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  })

describe("Kilo proxy fetch", () => {
  test("passes direct responses through without loading proxies", async () => {
    const mock = mockFetch(() => status(200, "ok"))
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => {
        throw new Error("proxies must not load for a successful direct request")
      },
      validate: async () => {
        throw new Error("proxies must not validate for a successful direct request")
      },
    })

    const response = await proxyFetch(direct, { method: "POST", body: "payload" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined])
    expect(mock.calls[0]?.body).toBe("payload")
  })

  test("uses a validated proxy after a direct 429", async () => {
    const validated: string[] = []
    const mock = mockFetch((call) => (call.proxy === undefined ? status(429, "limit") : status(200, "via proxy")))
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async (proxy) => {
        validated.push(proxy)
        return true
      },
    })

    const response = await proxyFetch(direct, { method: "POST", body: "payload" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("via proxy")
    expect(validated).toEqual([proxyURL(proxy1)])
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
    expect(mock.calls.map((call) => call.body)).toEqual(["payload", "payload"])
  })

  test("switches to a different proxy when the first proxy is also rate limited", async () => {
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      if (call.proxy === proxyURL(proxy1)) return status(429, "proxy limit")
      return status(200, "second proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("second proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1), proxyURL(proxy2)])
  })

  test("returns Kilo's upstream provider rate limit immediately instead of rotating exit IPs", async () => {
    const upstream = JSON.stringify({
      error: {
        message: "Provider returned error",
        code: 429,
        metadata: { raw: "prime-intellect/intellect-4:free is temporarily rate-limited upstream." },
      },
    })
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return quota429()
      if (call.proxy === proxyURL(proxy1)) return new Response(upstream, { status: 429 })
      return status(200, "second proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(429)
    expect(await response.text()).toBe(upstream)
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("keeps using the working proxy for later requests and rotates after it is limited", async () => {
    let limited = false
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      if (call.proxy === proxyURL(proxy1)) return limited ? status(429, "proxy limit") : status(200, "first")
      return status(200, "second")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
      validate: async () => true,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await first.text()).toBe("first")
    const second = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await second.text()).toBe("first")
    limited = true
    const third = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await third.text()).toBe("second")
    expect(mock.calls.map((call) => call.proxy)).toEqual([
      undefined,
      proxyURL(proxy1),
      proxyURL(proxy1),
      proxyURL(proxy1),
      proxyURL(proxy2),
    ])
  })

  test("returns the direct 429 when the proxy pool is exhausted", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(429, "direct limit") : status(429, "proxy limit"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(429)
    expect(await response.text()).toBe("direct limit")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("tries the next proxy when a proxy connection fails", async () => {
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      if (call.proxy === proxyURL(proxy1)) throw new Error("proxy connection refused")
      return status(200, "second proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("second proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1), proxyURL(proxy2)])
  })

  test("rejects proxies that fail validation and keeps looking", async () => {
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      return status(200, "healthy proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
      validate: async (proxy) => proxy === proxyURL(proxy2),
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy2)])
  })

  test("buffers a streamed request body and replays it through the proxy", async () => {
    const bodies: string[] = []
    const mock: typeof fetch = Object.assign(
      async (_input: Parameters<typeof fetch>[0], init?: BunFetchRequestInit) => {
        bodies.push(init?.body instanceof ArrayBuffer ? await new Response(init.body).text() : String(init?.body))
        return init?.proxy === undefined ? status(429, "direct limit") : status(200, "via proxy")
      },
      { preconnect: () => {} },
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed-"))
        controller.enqueue(new TextEncoder().encode("payload"))
        controller.close()
      },
    })
    const response = await proxyFetch(direct, { method: "POST", body, duplex: "half" } as BunFetchRequestInit)

    expect(response.status).toBe(200)
    expect(bodies).toEqual(["streamed-payload", "streamed-payload"])
  })

  test("does not abort a proxy response stream after its headers arrive", async () => {
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("first"))
          await Bun.sleep(80)
          controller.enqueue(new TextEncoder().encode("second"))
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
      proxyHeaderTimeoutMs: 25,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("firstsecond")
  })

  test("switches to a proxy immediately when direct returns a 429 with a short retry window", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined
        ? new Response("limit", { status: 429, headers: { "retry-after": "0" } })
        : status(200, "via proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("via proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("switches to a proxy immediately when direct returns a gateway error", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(503, "upstream unavailable") : status(200, "via proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("via proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("switches to a proxy immediately when direct returns a 403 gateway rejection", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(403, "blocked") : status(200, "via proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("via proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("rotates to the next proxy when a proxy returns a gateway error", async () => {
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(500, "direct failed")
      if (call.proxy === proxyURL(proxy1)) return status(503, "proxy upstream failed")
      return status(200, "second proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("second proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1), proxyURL(proxy2)])
  })

  test("cancels a limited proxy response without waiting for its body before rotating", async () => {
    let canceled = false
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      if (call.proxy === proxyURL(proxy1)) {
        const body = new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>(() => {})
          },
          cancel() {
            canceled = true
          },
        })
        return new Response(body, { status: 429 })
      }
      return status(200, "second proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("second proxy")
    expect(canceled).toBe(true)
  })

  test("returns the direct failure without retrying direct after all proxies fail", async () => {
    let directCalls = 0
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) {
        directCalls += 1
        return status(502, "direct gateway failed")
      }
      throw new Error("proxy connection refused")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(502)
    expect(await response.text()).toBe("direct gateway failed")
    expect(directCalls).toBe(1)
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("uses the working proxy directly after a direct failure cools the direct path", async () => {
    let first = true
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return first ? status(503, "direct down") : status(200, "direct recovered")
      if (first) {
        first = false
        return status(200, "via proxy")
      }
      return status(200, "via proxy again")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const firstResponse = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await firstResponse.text()).toBe("via proxy")
    const secondResponse = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await secondResponse.text()).toBe("via proxy again")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1), proxyURL(proxy1)])
  })

  test("falls through to proxies when a direct 429 advertises no retry window", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(429, "direct limit") : status(200, "via proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("keeps using the working proxy after the direct cooldown expires", async () => {
    let time = 0
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(503, "direct down") : status(200, "via proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
      now: () => time,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await first.text()).toBe("via proxy")
    time += 10 * 60_000
    const second = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await second.text()).toBe("via proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1), proxyURL(proxy1)])
  })

  test("validates remembered cache proxies before loading the public pool", async () => {
    const validated: string[] = []
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(429, "direct limit") : status(200, "via cached proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => {
        throw new Error("public pool must not load when a cached proxy is healthy")
      },
      validate: async (proxy) => {
        validated.push(proxy)
        return true
      },
      loadCache: async () => [proxyURL(proxy1)],
      saveCache: async () => {},
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("via cached proxy")
    expect(validated).toEqual([proxyURL(proxy1)])
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy1)])
  })

  test("falls back to public discovery when remembered proxies are stale", async () => {
    const stale = Array.from({ length: 8 }, (_, index) => `http://198.51.100.${index + 10}:8080`)
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      if (call.proxy === proxyURL(proxy2)) return status(200, "fresh proxy")
      return status(429, "stale proxy limited")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy2],
      validate: async (proxy) => proxy === proxyURL(proxy2),
      loadCache: async () => stale,
      saveCache: async () => {},
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("fresh proxy")
    expect(mock.calls.map((call) => call.proxy)).toEqual([undefined, proxyURL(proxy2)])
  })

  test("validates proxies against chat completions and rejects promotion-limited proxies", async () => {
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return status(429, "direct limit")
      if (call.url.endsWith("/models")) return status(200, JSON.stringify({ data: [] }))
      if (call.proxy === proxyURL(proxy1)) return status(429, "promotion limit")
      return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "OK" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1, proxy2],
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ choices: [{ index: 0, message: { role: "assistant", content: "OK" } }] })
    const proxied = mock.calls.filter((call) => call.proxy !== undefined)
    expect(proxied.length).toBeGreaterThanOrEqual(3)
    expect(proxied.every((call) => call.url === direct && call.method === "POST")).toBe(true)
    expect(proxied.some((call) => call.url.endsWith("/models"))).toBe(false)
    expect(mock.calls[mock.calls.length - 1]?.proxy).toBe(proxyURL(proxy2))
  })

  test("shares one proxy validation across concurrent requests", async () => {
    let validations = 0
    let signalValidation!: () => void
    const validating = new Promise<void>((resolve) => {
      signalValidation = resolve
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(429, "direct limit") : status(200, "shared proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => {
        validations += 1
        signalValidation()
        await gate
        return true
      },
    })

    const first = proxyFetch(direct, { method: "POST", body: "{}" })
    const second = proxyFetch(direct, { method: "POST", body: "{}" })
    await validating
    release()
    const [responseA, responseB] = await Promise.all([first, second])

    expect(responseA.status).toBe(200)
    expect(responseB.status).toBe(200)
    expect(validations).toBe(1)
  })

  test("records a working proxy to the cache for later sessions", async () => {
    const saved: string[][] = []
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(429, "direct limit") : status(200, "via proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
      saveCache: async (proxies) => {
        saved.push([...proxies])
      },
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(saved).toEqual([[proxyURL(proxy1)]])
  })

  test("returns a non-retryable proxy error instead of Kilo's quota signup pitch when every proxy fails", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined ? quota429() : new Response("proxy dead", { status: 502 }),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => false,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(503)
    expect(response.headers.get("x-should-retry")).toBe("false")
    const body = await response.text()
    expect(body).toContain("KILO_PROXY_UNAVAILABLE")
    expect(body).not.toContain("PROMOTION_MODEL_LIMIT_REACHED")
    expect(body).not.toContain("KILO_API_KEY")
    expect(body).not.toContain("quota for this IP")
  })

  test("leaves non-quota 429 bodies untouched", async () => {
    const mock = mockFetch(() => status(429, "temporarily rate-limited upstream"))
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => {
        throw new Error("no candidates needed")
      },
    })

    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(429)
    expect(await response.text()).toBe("temporarily rate-limited upstream")
  })

  test("fast-fails a later request after an exhausted lookup without revalidating", async () => {
    let validations = 0
    const mock = mockFetch((call) => (call.proxy === undefined ? quota429() : status(200, "never used")))
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => {
        validations += 1
        return false
      },
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(first.status).toBe(503)
    const afterFirst = validations

    const second = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(second.status).toBe(503)
    expect(validations).toBe(afterFirst)
    expect(await second.json()).toMatchObject({ error: { code: "KILO_PROXY_UNAVAILABLE" } })
  })

  test("does not call direct again while it is cooling after all proxies fail", async () => {
    let directCalls = 0
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) {
        directCalls += 1
        return status(503, "direct down")
      }
      throw new Error("proxy dead")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(first.status).toBe(503)
    expect(directCalls).toBe(1)

    const second = await proxyFetch(direct, { method: "POST", body: "{}" }).catch((error) => error)
    expect(second).toBeInstanceOf(Error)
    expect(directCalls).toBe(1)
  })

  test("falls back to direct when the sticky proxy fails and direct is not cooling", async () => {
    let time = 0
    let phase = 0
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) {
        if (phase === 0) return status(429, "direct limit")
        return status(200, "direct fallback")
      }
      if (phase === 0) {
        phase = 1
        return status(200, "via proxy")
      }
      return status(429, "proxy limited")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
      now: () => time,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await first.text()).toBe("via proxy")
    time += 6 * 60_000
    const second = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(await second.text()).toBe("direct fallback")
    expect(mock.calls.map((call) => call.proxy)).toEqual([
      undefined,
      proxyURL(proxy1),
      proxyURL(proxy1),
      undefined,
    ])
  })

  test("rotates past a hanging cached proxy to a working fresh proxy", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(429, "direct limit") : status(200, "fresh proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy2],
      validate: async (proxy) => {
        if (proxy === proxyURL(proxy1)) return new Promise<boolean>(() => {})
        return true
      },
      loadCache: async () => [proxyURL(proxy1)],
      saveCache: async () => {},
    })

    const started = Date.now()
    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("fresh proxy")
    expect(Date.now() - started).toBeLessThan(1000)
  })

  test("does not wait for a hanging cache load before using the public pool", async () => {
    const mock = mockFetch((call) =>
      call.proxy === undefined ? status(429, "direct limit") : status(200, "fresh proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy2],
      validate: async () => true,
      loadCache: () => new Promise(() => {}),
      saveCache: async () => {},
    })

    const started = Date.now()
    const response = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("fresh proxy")
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test("cools a quota-limited proxy for a full window before revalidating it", async () => {
    let time = 0
    let validations = 0
    const mock = mockFetch(() => quota429())
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => {
        validations += 1
        return true
      },
      now: () => time,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(first.status).toBe(503)
    expect(validations).toBe(1)

    time += 15 * 60_000
    const middle = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(middle.status).toBe(503)
    expect(validations).toBe(1)

    time += 16 * 60_000
    const last = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(last.status).toBe(503)
    expect(validations).toBe(2)
  })

  test("scales the proxy header timeout with the request body size", () => {
    expect(proxyHeaderTimeoutMsForBody(10_000, 0)).toBe(10_000)
    expect(proxyHeaderTimeoutMsForBody(10_000, 64 * 1024)).toBe(11_000)
    expect(proxyHeaderTimeoutMsForBody(10_000, 2_200_000)).toBeGreaterThan(40_000)
    expect(proxyHeaderTimeoutMsForBody(10_000, 100_000_000)).toBe(180_000)
    expect(proxyHeaderTimeoutMsForBody(30, 1024, 1024, 500)).toBe(500)
  })

  test("waits for response headers longer when uploading a large request body", async () => {
    const mock = mockFetch(async (call) => {
      if (call.proxy === undefined) return quota429()
      await Bun.sleep(60)
      return status(200, "large via proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
      proxyHeaderTimeoutMs: 30,
      proxyUploadBytesPerSecond: 1024 * 1024,
    })

    const response = await proxyFetch(direct, { method: "POST", body: "x".repeat(512 * 1024) })

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("large via proxy")
  })

  test("retries a transient validation failure after the network recovers", async () => {
    let time = 0
    let networkUp = false
    let validations = 0
    const mock = mockFetch((call) =>
      call.proxy === undefined ? quota429() : status(200, "via recovered proxy"),
    )
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => {
        validations += 1
        if (!networkUp) throw new TypeError("Unable to connect. Is the computer able to access the url?")
        return true
      },
      now: () => time,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(first.status).toBe(503)
    expect(await first.json()).toMatchObject({ error: { code: "KILO_PROXY_UNAVAILABLE" } })

    networkUp = true
    time += 10_000
    const second = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(second.status).toBe(200)
    expect(await second.text()).toBe("via recovered proxy")
    expect(validations).toBe(2)
  })

  test("keeps using a remembered cache proxy after a transient validation failure", async () => {
    let time = 0
    let networkUp = false
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return quota429()
      if (call.proxy === proxyURL(proxy1)) return status(200, "via cached proxy")
      return status(429, "public proxy limited")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy2],
      validate: async (proxy) => {
        if (proxy === proxyURL(proxy1)) {
          if (!networkUp) throw new TypeError("Unable to connect.")
          return true
        }
        return false
      },
      loadCache: async () => [proxyURL(proxy1)],
      saveCache: async () => {},
      now: () => time,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(first.status).toBe(503)

    networkUp = true
    time += 10_000
    const second = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(second.status).toBe(200)
    expect(await second.text()).toBe("via cached proxy")
    expect(mock.calls.filter((call) => call.proxy !== undefined).at(-1)?.proxy).toBe(proxyURL(proxy1))
  })

  test("recovers after a proxy transport failure instead of locking the pool for minutes", async () => {
    let time = 0
    let proxyUp = false
    const mock = mockFetch((call) => {
      if (call.proxy === undefined) return quota429()
      if (!proxyUp) throw new TypeError("Unable to connect. Is the computer able to access the url?")
      return status(200, "via recovered proxy")
    })
    const proxyFetch = createKiloProxyFetch({
      fetch: mock.fetch,
      loadCandidates: async () => [proxy1],
      validate: async () => true,
      now: () => time,
    })

    const first = await proxyFetch(direct, { method: "POST", body: "{}" })
    expect(first.status).toBe(503)

    proxyUp = true
    time += 40_000
    const second = await proxyFetch(direct, { method: "POST", body: "{}" })

    expect(second.status).toBe(200)
    expect(await second.text()).toBe("via recovered proxy")
  })

})

describe("Kilo proxy source loading", () => {
  test("retries transient source failures and caches the merged pool", async () => {
    const proxy = "http://198.51.100.1:8080"
    let mode: "permanent" | "transient" | "cached" = "permanent"
    let calls = 0
    const attempts = new Map<string, number>()
    const fetchImpl = Object.assign(
      async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (mode === "cached") throw new Error("cached pool must not refetch sources")
        calls += 1
        if (mode === "permanent") return status(404)
        const attempt = (attempts.get(url) ?? 0) + 1
        attempts.set(url, attempt)
        if (attempt === 1) throw new TypeError("Unable to connect.")
        if (url.includes("raw.githubusercontent.com") && !url.endsWith(".txt"))
          return Response.json([
            { protocol: "http", host: "198.51.100.1", port: 8080, timeout: 1, score: 1, https: false },
          ])
        return new Response("198.51.100.1:8080\n", { status: 200 })
      },
      { preconnect: () => {} },
    )

    expect(await loadDefaultCandidates(fetchImpl)).toEqual([])
    expect(calls).toBe(5)

    mode = "transient"
    calls = 0
    attempts.clear()
    expect(await loadDefaultCandidates(fetchImpl)).toEqual([proxy])
    expect(calls).toBe(10)

    mode = "cached"
    calls = 0
    expect(await loadDefaultCandidates(fetchImpl)).toEqual([proxy])
    expect(calls).toBe(0)
  })
})

describe("Kilo proxy list parsing", () => {
  test("normalizes HTTP proxy entries and rejects other protocols", () => {
    expect(normalizeProxy("198.51.100.1:8080")).toBe("http://198.51.100.1:8080")
    expect(normalizeProxy("https://198.51.100.1:8443")).toBe("https://198.51.100.1:8443")
    expect(normalizeProxy("socks5://198.51.100.1:1080")).toBeUndefined()
    expect(normalizeProxy("user:pass@198.51.100.1:8080")).toBeUndefined()
    expect(normalizeProxy("999.1.1.1:8080")).toBeUndefined()
    expect(normalizeProxy("198.51.100.1")).toBeUndefined()

    expect(
      parseProxyText("198.51.100.1:8080\n# comment\nhttp://198.51.100.2:3128\nsocks5://198.51.100.3:1080\n"),
    ).toEqual(["http://198.51.100.1:8080", "http://198.51.100.2:3128"])
  })

  test("parses and ranks JSON proxy sources", () => {
    expect(
      parseProxyJson(
        JSON.stringify([
          { protocol: "http", host: "198.51.100.1", port: 8080, timeout: 0.9 },
          { protocol: "socks5", host: "198.51.100.2", port: 1080, timeout: 0.1 },
          { protocol: "http", host: "198.51.100.3", port: 3128, timeout: 0.2 },
        ]),
        "monosans",
      ),
    ).toEqual(["http://198.51.100.3:3128", "http://198.51.100.1:8080"])

    expect(
      parseProxyJson(
        JSON.stringify([
          { protocol: "http", ip: "198.51.100.1", port: 8080, score: 1 },
          { protocol: "http", ip: "198.51.100.2", port: 3128, score: 5 },
          { protocol: "socks4", ip: "198.51.100.3", port: 1080, score: 10 },
        ]),
        "proxifly",
      ),
    ).toEqual(["http://198.51.100.2:3128", "http://198.51.100.1:8080"])

    expect(parseProxyJson("{", "monosans")).toEqual([])
  })

})
