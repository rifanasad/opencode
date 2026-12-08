/**
 * User-Agent management.
 *
 * The default is the truthful opencode identity. A custom value is allowed for
 * deployments that need a distinct product token, but browser and common client
 * strings are rejected: the point is honest identification, never impersonation
 * to get around quotas or access rules.
 */

export interface UserAgentConfig {
  enabled?: boolean
  mode?: "default" | "custom"
  value?: string
  providers?: Readonly<Record<string, string>>
}

const IMPERSONATED = [
  /^Mozilla\//i,
  /AppleWebKit/i,
  /Chrome\//i,
  /Safari\//i,
  /Firefox\//i,
  /Edg\//i,
  /OPR\//i,
  /Gecko\//i,
  /^curl\//i,
  /^Wget\//i,
  /^PostmanRuntime\//i,
  /^python-requests\//i,
  /^Go-http-client\//i,
  /^okhttp\//i,
  /^node-fetch\//i,
  /^axios\//i,
  /^undici\//i,
]

export interface Validation {
  ok: boolean
  reason?: string
}

export function validateUserAgent(value: string): Validation {
  if (value.trim() === "") return { ok: false, reason: "User-Agent must not be empty" }
  if (!/^[\x20-\x7e]+$/.test(value)) return { ok: false, reason: "User-Agent must be printable ASCII" }
  if (value.length > 512) return { ok: false, reason: "User-Agent must be 512 characters or fewer" }
  if (IMPERSONATED.some((pattern) => pattern.test(value))) {
    return { ok: false, reason: "User-Agent must not impersonate a browser or another client" }
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[^\s()]+(?: \([^)]*\))?$/.test(value)) {
    return { ok: false, reason: "User-Agent must look like product/version (optional comment)" }
  }
  return { ok: true }
}

/** Resolves the header value for a provider, falling back to the truthful default. */
export function resolveUserAgent(
  config: UserAgentConfig | undefined,
  providerID: string,
  fallback: string,
): string {
  if (!config?.enabled) return fallback
  const provider = config.providers?.[providerID]?.trim()
  if (provider) {
    const result = validateUserAgent(provider)
    if (result.ok) return provider
  }
  if (config.mode === "custom") {
    const custom = config.value?.trim()
    if (custom) {
      const result = validateUserAgent(custom)
      if (result.ok) return custom
    }
  }
  return fallback
}

/** Sets a header case-insensitively, preserving the caller's record shape. */
export function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const existing = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase())
  if (existing !== undefined && existing !== name) delete headers[existing]
  headers[name] = value
}
