/**
 * Versioned settings storage.
 *
 * The file is intentionally separate from `opencode.json`: settings written by
 * the CLI must never rewrite unrelated user configuration or comments. The
 * `olliecode` block in `opencode.json` still wins over this file, so power users
 * can override managed settings without editing the store.
 *
 * Writes are atomic and owner-only. A future version is reported instead of
 * being silently downgraded.
 */

import fs from "node:fs"
import path from "node:path"
import { validateProfiles, type PromptsConfig } from "./prompts"
import { validateProxy, type ProxyConfig } from "./proxy"
import { validateUserAgent, type UserAgentConfig } from "./useragent"
import type { AgentsConfig } from "./agents"

export const CURRENT_VERSION = 1
const FILE = "olliecode.json"

export interface QuotaConfig {
  enabled?: boolean
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  jitter?: number
  respectRetryAfter?: boolean
  maxRetryAfterMs?: number
}

export interface IdentityConfig {
  enabled?: boolean
}

export interface OlliecodeSettings {
  enabled?: boolean
  prompts?: PromptsConfig
  agents?: AgentsConfig
  quota?: QuotaConfig
  userAgent?: UserAgentConfig
  identity?: IdentityConfig
  proxy?: ProxyConfig
  diagnostics?: boolean
}

export interface SettingsDocument {
  version: number
  updatedAt?: string
  settings: OlliecodeSettings
}

export type ReadResult =
  | { type: "ok"; document: SettingsDocument; migrated: boolean }
  | { type: "missing" }
  | { type: "error"; reason: string }

export type Migration =
  | { ok: true; document: SettingsDocument; migrated: boolean }
  | { ok: false; reason: string }

export function settingsPath(dir: string): string {
  return path.join(dir, FILE)
}

export function defaults(): OlliecodeSettings {
  return {
    enabled: true,
    prompts: { enabled: false, active: undefined, profiles: {}, previewLimit: 2_000 },
    agents: { enabled: false, extraFiles: [], reportConflicts: true },
    quota: {
      enabled: false,
      maxAttempts: 4,
      baseDelayMs: 1_000,
      maxDelayMs: 60_000,
      jitter: 0.5,
      respectRetryAfter: true,
      maxRetryAfterMs: 300_000,
    },
    userAgent: { enabled: false, mode: "default", value: "" },
    identity: { enabled: true },
    proxy: { enabled: false, noProxy: [], providers: {} },
    diagnostics: false,
  }
}

export function readSettings(dir: string): ReadResult {
  let raw: string
  try {
    raw = fs.readFileSync(settingsPath(dir), "utf8")
  } catch (error) {
    if (isMissing(error)) return { type: "missing" }
    return { type: "error", reason: error instanceof Error ? error.message : String(error) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { type: "error", reason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` }
  }
  const migration = migrate(parsed)
  if (!migration.ok) return { type: "error", reason: migration.reason }
  return { type: "ok", document: migration.document, migrated: migration.migrated }
}

export function writeSettings(dir: string, settings: OlliecodeSettings, now = new Date()): SettingsDocument {
  const document: SettingsDocument = {
    version: CURRENT_VERSION,
    updatedAt: now.toISOString(),
    settings,
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = settingsPath(dir)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  return document
}

export function migrate(raw: unknown): Migration {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "settings must be a JSON object" }
  }
  const record = raw as Record<string, unknown>
  const version = record.version
  if (version === undefined) {
    // Version 0: the settings object was stored at the top level.
    return { ok: true, document: { version: CURRENT_VERSION, settings: record as OlliecodeSettings }, migrated: true }
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return { ok: false, reason: `invalid settings version: ${String(version)}` }
  }
  if (version > CURRENT_VERSION) {
    return {
      ok: false,
      reason: `settings version ${version} was written by a newer opencode; this build supports version ${CURRENT_VERSION}`,
    }
  }
  const settings = record.settings
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    return { ok: false, reason: "settings document has no settings object" }
  }
  return {
    ok: true,
    document: {
      version,
      ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
      settings: settings as OlliecodeSettings,
    },
    migrated: version !== CURRENT_VERSION,
  }
}

const RECORD_KEYS = new Set(["profiles", "providers"])

export function getValue(settings: OlliecodeSettings, key: string): unknown {
  const segments = key.split(".").filter((segment) => segment !== "")
  if (segments.length === 0) return undefined
  let current: unknown = settings
  for (const segment of segments) {
    if (typeof current !== "object" || current === null) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

export type SetResult = { ok: true; settings: OlliecodeSettings } | { ok: false; reason: string }

/**
 * Sets a dot path. Known scalar paths are type-checked against the defaults;
 * `prompts.profiles.<key>.<field>` and `proxy.providers.<id>` accept strings.
 */
export function setValue(settings: OlliecodeSettings, key: string, raw: string): SetResult {
  const segments = key.split(".").filter((segment) => segment !== "")
  if (segments.length === 0) return { ok: false, reason: "empty setting path" }
  if (!(segments[0]! in defaults())) return { ok: false, reason: `unknown setting "${key}"` }
  const known = getValue(defaults(), key)
  const dynamic = segments.some((segment) => RECORD_KEYS.has(segment))

  if (known === undefined && !dynamic) return { ok: false, reason: `unknown setting "${key}"` }

  const parsed = parseValue(raw)
  if (known !== undefined && !sameKind(known, parsed)) {
    return { ok: false, reason: `"${key}" expects ${describeKind(known)}, got ${describeKind(parsed)}` }
  }
  if (segments[0] === "userAgent" && (segments[1] === "value" || segments.includes("providers"))) {
    const validation = validateUserAgent(String(parsed))
    if (!validation.ok) return { ok: false, reason: validation.reason ?? "invalid User-Agent" }
  }

  const next = structuredClone(settings)
  let cursor: Record<string, unknown> = next as Record<string, unknown>
  for (let index = 0; index < segments.length - 1; index++) {
    const segment = segments[index]!
    const child = cursor[segment]
    if (child === undefined) {
      cursor[segment] = {}
    } else if (typeof child !== "object" || child === null || Array.isArray(child)) {
      return { ok: false, reason: `"${segments.slice(0, index + 1).join(".")}" is not a section` }
    }
    cursor = cursor[segment] as Record<string, unknown>
  }
  cursor[segments.at(-1)!] = parsed
  return { ok: true, settings: next }
}

function parseValue(raw: string): unknown {
  const text = raw.trim()
  if (text === "true") return true
  if (text === "false") return false
  if (text === "null") return null
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text)
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return raw
}

function sameKind(expected: unknown, actual: unknown): boolean {
  if (expected === null) return actual === null
  if (Array.isArray(expected)) return Array.isArray(actual)
  if (typeof expected === "object") return typeof actual === "object" && actual !== null && !Array.isArray(actual)
  return typeof expected === typeof actual
}

function describeKind(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "an array"
  if (typeof value === "object") return "an object"
  return `a ${typeof value}`
}

/** Validates every known section. Returns human-readable problems. */
export function validateSettings(settings: OlliecodeSettings): string[] {
  const problems: string[] = []
  problems.push(...validateProfiles(settings.prompts))
  problems.push(...validateProxy(settings.proxy))
  const ua = settings.userAgent
  if (ua?.enabled && ua.mode === "custom") {
    if (ua.value === undefined) problems.push("userAgent.value is required when mode is custom")
    else {
      const result = validateUserAgent(ua.value)
      if (!result.ok) problems.push(result.reason ?? "invalid User-Agent")
    }
  }
  for (const [provider, value] of Object.entries(ua?.providers ?? {})) {
    const result = validateUserAgent(value)
    if (!result.ok) problems.push(`userAgent.providers.${provider}: ${result.reason}`)
  }
  const quota = settings.quota
  if (quota?.enabled) {
    if (quota.maxAttempts !== undefined && (!Number.isInteger(quota.maxAttempts) || quota.maxAttempts < 1)) {
      problems.push("quota.maxAttempts must be an integer >= 1")
    }
    for (const key of ["baseDelayMs", "maxDelayMs", "maxRetryAfterMs"] as const) {
      const value = quota[key]
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) problems.push(`quota.${key} must be >= 0`)
    }
    if (quota.jitter !== undefined && (quota.jitter < 0 || quota.jitter > 1)) {
      problems.push("quota.jitter must be between 0 and 1")
    }
  }
  return problems
}

/** Deep-merges the config block over the settings file; the config block wins. */
export function mergeSettings(base: OlliecodeSettings, override: OlliecodeSettings | undefined): OlliecodeSettings {
  if (!override) return base
  const result: OlliecodeSettings = { ...base }
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue
    const current = (result as Record<string, unknown>)[key]
    if (isPlainObject(current) && isPlainObject(value)) {
      ;(result as Record<string, unknown>)[key] = { ...current, ...value }
    } else {
      ;(result as Record<string, unknown>)[key] = value
    }
  }
  return result
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
}
