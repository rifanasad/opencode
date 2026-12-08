import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  CURRENT_VERSION,
  defaults,
  getValue,
  mergeSettings,
  migrate,
  readSettings,
  setValue,
  settingsPath,
  validateSettings,
  writeSettings,
} from "./settings"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "olliecode-settings-"))
}

describe("migrate", () => {
  test("wraps a versionless document", () => {
    const result = migrate({ enabled: true, prompts: { enabled: true } })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.document.version).toBe(CURRENT_VERSION)
      expect(result.document.settings.prompts?.enabled).toBe(true)
      expect(result.migrated).toBe(true)
    }
  })

  test("accepts the current version", () => {
    const result = migrate({ version: CURRENT_VERSION, settings: { enabled: false } })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.migrated).toBe(false)
      expect(result.document.settings.enabled).toBe(false)
    }
  })

  test("refuses a newer version and malformed documents", () => {
    expect(migrate({ version: 99, settings: {} })).toMatchObject({ ok: false })
    expect(migrate({ version: 1, settings: [] })).toMatchObject({ ok: false })
    expect(migrate({ version: "1", settings: {} })).toMatchObject({ ok: false })
    expect(migrate([])).toMatchObject({ ok: false })
  })
})

describe("readSettings and writeSettings", () => {
  test("round-trips through the file store", () => {
    const dir = tempDir()
    const settings = defaults()
    settings.prompts = { enabled: true, active: "review", profiles: { review: { instructions: "Check." } } }
    writeSettings(dir, settings, new Date("2026-01-01T00:00:00.000Z"))
    const result = readSettings(dir)
    expect(result.type).toBe("ok")
    if (result.type === "ok") {
      expect(result.document.settings).toEqual(settings)
      expect(result.document.updatedAt).toBe("2026-01-01T00:00:00.000Z")
    }
    expect(fs.statSync(settingsPath(dir)).mode & 0o777).toBe(0o600)
  })

  test("reports a missing file and invalid JSON", () => {
    const dir = tempDir()
    expect(readSettings(dir)).toEqual({ type: "missing" })
    fs.writeFileSync(settingsPath(dir), "{")
    expect(readSettings(dir).type).toBe("error")
  })

  test("reads and reports a versionless file as migrated", () => {
    const dir = tempDir()
    fs.writeFileSync(settingsPath(dir), JSON.stringify({ enabled: true }))
    const result = readSettings(dir)
    expect(result.type).toBe("ok")
    if (result.type === "ok") expect(result.migrated).toBe(true)
  })
})

describe("getValue and setValue", () => {
  test("reads nested values", () => {
    expect(getValue(defaults(), "quota.maxAttempts")).toBe(4)
    expect(getValue(defaults(), "prompts.profiles.review")).toBeUndefined()
  })

  test("sets and type-checks known paths", () => {
    const result = setValue(defaults(), "quota.maxAttempts", "6")
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.settings.quota?.maxAttempts).toBe(6)

    expect(setValue(defaults(), "quota.maxAttempts", "many")).toMatchObject({ ok: false })
    expect(setValue(defaults(), "quota.enabled", "true")).toMatchObject({ ok: true })
    expect(setValue(defaults(), "does.not.exist", "1")).toMatchObject({ ok: false })
  })

  test("supports profiles and provider maps", () => {
    const first = setValue(defaults(), "prompts.profiles.review.instructions", "Check the diff.")
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const second = setValue(first.settings, "prompts.profiles.review.providers", '["openai"]')
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.settings.prompts?.profiles?.review).toEqual({ instructions: "Check the diff.", providers: ["openai"] })
  })

  test("rejects an impersonating User-Agent", () => {
    expect(setValue(defaults(), "userAgent.value", "Mozilla/5.0")).toMatchObject({ ok: false })
    expect(setValue(defaults(), "userAgent.value", "company-agent/1.0")).toMatchObject({ ok: true })
  })
})

describe("mergeSettings", () => {
  test("lets the config block win and merges sections", () => {
    const base = defaults()
    base.quota = { enabled: true, maxAttempts: 4, baseDelayMs: 1_000 }
    const merged = mergeSettings(base, { quota: { enabled: false, maxAttempts: 2 }, diagnostics: true })
    expect(merged.quota).toEqual({ enabled: false, maxAttempts: 2, baseDelayMs: 1_000 })
    expect(merged.diagnostics).toBe(true)
  })

  test("returns the base without an override", () => {
    const base = defaults()
    expect(mergeSettings(base, undefined)).toBe(base)
  })
})

describe("validateSettings", () => {
  test("accepts defaults", () => {
    expect(validateSettings(defaults())).toEqual([])
  })

  test("reports invalid sections", () => {
    const problems = validateSettings({
      ...defaults(),
      prompts: { enabled: true, active: "missing" },
      quota: { enabled: true, maxAttempts: 0, jitter: 2 },
      userAgent: { enabled: true, mode: "custom", value: "curl/8" },
      proxy: { enabled: true, http: "ftp://bad" },
    })
    expect(problems.length).toBeGreaterThanOrEqual(4)
    expect(problems.some((problem) => problem.includes("does not exist"))).toBe(true)
    expect(problems).toContain("quota.maxAttempts must be an integer >= 1")
    expect(problems).toContain("quota.jitter must be between 0 and 1")
    expect(problems.some((problem) => problem.includes("impersonate"))).toBe(true)
    expect(problems.some((problem) => problem.startsWith("http:"))).toBe(true)
  })
})
