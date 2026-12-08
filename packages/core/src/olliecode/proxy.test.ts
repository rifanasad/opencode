import { describe, expect, test } from "bun:test"
import {
  fetchProxyInit,
  matchesNoProxy,
  parseProxy,
  proxyEnvironment,
  redactProxy,
  resolveProxy,
  validateProxy,
  type ProxyConfig,
} from "./proxy"

describe("parseProxy", () => {
  test("parses each supported scheme with default ports", () => {
    expect(parseProxy("http://127.0.0.1:8080")).toMatchObject({
      ok: true,
      proxy: { scheme: "http", host: "127.0.0.1", port: 8080, url: "http://127.0.0.1:8080" },
    })
    expect(parseProxy("https://proxy.example.com")).toMatchObject({
      ok: true,
      proxy: { scheme: "https", port: 443 },
    })
    expect(parseProxy("socks5://localhost")).toMatchObject({ ok: true, proxy: { scheme: "socks5", port: 1080 } })
    expect(parseProxy("socks5h://[::1]:9050")).toMatchObject({ ok: true, proxy: { scheme: "socks5h", host: "::1" } })
  })

  test("keeps credentials", () => {
    const result = parseProxy("http://user:pa%40ss@example.com:3128")
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.proxy.username).toBe("user")
      expect(result.proxy.password).toBe("pa@ss")
      expect(result.proxy.url).toBe("http://user:pa@ss@example.com:3128")
    }
  })

  test("rejects unsupported or malformed values", () => {
    expect(parseProxy("").ok).toBe(false)
    expect(parseProxy("ftp://example.com").ok).toBe(false)
    expect(parseProxy("http://example.com/path").ok).toBe(false)
    expect(parseProxy("http://example.com?q=1").ok).toBe(false)
    expect(parseProxy("not a url").ok).toBe(false)
    expect(parseProxy("http://example.com:99999").ok).toBe(false)
  })
})

describe("redactProxy", () => {
  test("hides the password", () => {
    expect(redactProxy("http://user:secret@example.com:8080")).toBe("http://user:***@example.com:8080")
    expect(redactProxy("http://example.com:8080")).toBe("http://example.com:8080")
    expect(redactProxy("nope")).toBe("<invalid proxy url>")
  })
})

describe("matchesNoProxy", () => {
  test("matches exact hosts, subdomains, wildcards and ports", () => {
    expect(matchesNoProxy("localhost", 80, ["localhost"])).toBe(true)
    expect(matchesNoProxy("api.example.com", 443, [".example.com"])).toBe(true)
    expect(matchesNoProxy("example.com", 443, [".example.com"])).toBe(true)
    expect(matchesNoProxy("api.example.com", 443, ["example.com"])).toBe(true)
    expect(matchesNoProxy("example.com", 443, ["example.com:8443"])).toBe(false)
    expect(matchesNoProxy("example.com", 8443, ["example.com:8443"])).toBe(true)
    expect(matchesNoProxy("anything.test", 80, ["*"])).toBe(true)
    expect(matchesNoProxy("example.com", 443, [])).toBe(false)
  })
})

describe("resolveProxy", () => {
  const config: ProxyConfig = {
    enabled: true,
    http: "http://http.proxy:3128",
    https: "http://https.proxy:3128",
    socks5: "socks5://socks.proxy:1080",
    noProxy: ["localhost", ".internal"],
    providers: { openai: "http://openai.proxy:8080" },
  }

  test("returns nothing when disabled or bypassed", () => {
    expect(resolveProxy({ ...config, enabled: false }, { url: "https://api.example.com" })).toBeUndefined()
    expect(resolveProxy(config, { url: "https://localhost/v1" })).toBeUndefined()
    expect(resolveProxy(config, { url: "https://db.internal/v1" })).toBeUndefined()
  })

  test("uses the scheme default and per-provider overrides", () => {
    expect(resolveProxy(config, { url: "https://api.example.com" })).toBe("http://https.proxy:3128")
    expect(resolveProxy(config, { url: "http://api.example.com" })).toBe("http://http.proxy:3128")
    expect(resolveProxy(config, { providerID: "openai", url: "https://api.example.com" })).toBe(
      "http://openai.proxy:8080",
    )
  })

  test("falls back to socks5 when no scheme-specific proxy is set", () => {
    expect(resolveProxy({ enabled: true, socks5: "socks5://socks:1080" }, { url: "https://api.example.com" })).toBe(
      "socks5://socks:1080",
    )
  })
})

describe("proxyEnvironment and fetchProxyInit", () => {
  test("builds environment variables and merges noProxy entries", () => {
    const env = proxyEnvironment(
      { enabled: true, http: "http://p:1", https: "http://p:2", socks5: "socks5://p:3", noProxy: ["localhost"] },
      { noProxy: ["127.0.0.1", " "] },
    )
    expect(env).toEqual({
      HTTP_PROXY: "http://p:1",
      HTTPS_PROXY: "http://p:2",
      ALL_PROXY: "socks5://p:3",
      NO_PROXY: "127.0.0.1,localhost",
    })
    expect(proxyEnvironment({ enabled: false })).toEqual({})
  })

  test("passes the proxy option through", () => {
    expect(fetchProxyInit("http://p:1")).toEqual({ proxy: "http://p:1" })
    expect(fetchProxyInit(undefined)).toEqual({})
  })
})

describe("validateProxy", () => {
  test("reports invalid entries", () => {
    const problems = validateProxy({
      enabled: true,
      http: "ftp://bad",
      providers: { openai: "http://ok:1", anthropic: "http://bad:path" },
      connectTimeoutMs: 0,
    })
    expect(problems.some((problem) => problem.startsWith("http:"))).toBe(true)
    expect(problems.some((problem) => problem.startsWith("providers.anthropic:"))).toBe(true)
    expect(problems).toContain("connectTimeoutMs must be positive")
  })

  test("accepts a valid configuration", () => {
    expect(validateProxy({ enabled: true, http: "http://p:1", noProxy: ["localhost"] })).toEqual([])
  })
})
