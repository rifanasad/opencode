import { describe, expect, test } from "bun:test"
import { resolveUserAgent, setHeader, validateUserAgent } from "./useragent"

describe("validateUserAgent", () => {
  test("accepts a product token", () => {
    expect(validateUserAgent("opencode/2.4.5")).toEqual({ ok: true })
    expect(validateUserAgent("my-company-agent/1.0 (linux; aarch64)")).toEqual({ ok: true })
  })

  test("rejects browser and client impersonation", () => {
    for (const value of [
      "Mozilla/5.0 (X11; Linux) Chrome/120.0 Safari/537.36",
      "curl/8.5.0",
      "node-fetch/1.0",
      "python-requests/2.31",
    ]) {
      expect(validateUserAgent(value).ok).toBe(false)
    }
  })

  test("rejects empty, multiline and oversized values", () => {
    expect(validateUserAgent("   ").ok).toBe(false)
    expect(validateUserAgent("opencode/1\nX-Injected: yes").ok).toBe(false)
    expect(validateUserAgent(`a/${"b".repeat(600)}`).ok).toBe(false)
  })
})

describe("resolveUserAgent", () => {
  const fallback = "opencode/dev/2.4.5/terminal"

  test("uses the fallback unless enabled", () => {
    expect(resolveUserAgent(undefined, "openai", fallback)).toBe(fallback)
    expect(resolveUserAgent({ enabled: false, mode: "custom", value: "x/1" }, "openai", fallback)).toBe(fallback)
  })

  test("prefers a valid per-provider value", () => {
    const config = { enabled: true, mode: "custom" as const, value: "global/1", providers: { openai: "openai-proxy/2" } }
    expect(resolveUserAgent(config, "openai", fallback)).toBe("openai-proxy/2")
    expect(resolveUserAgent(config, "anthropic", fallback)).toBe("global/1")
  })

  test("ignores invalid custom values", () => {
    const config = { enabled: true, mode: "custom" as const, value: "Mozilla/5.0", providers: { openai: "curl/8" } }
    expect(resolveUserAgent(config, "openai", fallback)).toBe(fallback)
  })
})

describe("setHeader", () => {
  test("replaces an existing header case-insensitively", () => {
    const headers: Record<string, string> = { "user-agent": "old", accept: "*/*" }
    setHeader(headers, "User-Agent", "new/1")
    expect(headers).toEqual({ accept: "*/*", "User-Agent": "new/1" })
  })
})
