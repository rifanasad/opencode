/**
 * Explicit proxy configuration.
 *
 * Proxies are opt-in and never rotate. Supported schemes are HTTP, HTTPS and
 * SOCKS5 (`socks5:` and `socks5h:` for remote DNS). A request that matches
 * `noProxy` bypasses the proxy entirely. Whether SOCKS5 works depends on the
 * HTTP client in use; callers should treat an unsupported scheme as a
 * configuration error instead of silently falling back to a direct connection.
 */

export type ProxyScheme = "http" | "https" | "socks5" | "socks5h"

export interface ProxyConfig {
  enabled?: boolean
  http?: string
  https?: string
  socks5?: string
  noProxy?: readonly string[]
  providers?: Readonly<Record<string, string>>
  connectTimeoutMs?: number
  requestTimeoutMs?: number
}

export interface ParsedProxy {
  scheme: ProxyScheme
  host: string
  port: number
  username?: string
  password?: string
  /** Normalized URL without a trailing slash. */
  url: string
}

export type ParseResult = { ok: true; proxy: ParsedProxy } | { ok: false; reason: string }

const DEFAULT_PORTS: Record<ProxyScheme, number> = {
  http: 80,
  https: 443,
  socks5: 1080,
  socks5h: 1080,
}

const SCHEMES = new Set<string>(Object.keys(DEFAULT_PORTS))

export function parseProxy(value: string): ParseResult {
  const text = value.trim()
  if (text === "") return { ok: false, reason: "proxy URL is empty" }
  if (/\s/.test(text)) return { ok: false, reason: "proxy URL must not contain whitespace" }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, reason: `invalid proxy URL: ${text}` }
  }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase()
  if (!SCHEMES.has(scheme)) {
    return { ok: false, reason: `unsupported proxy scheme "${scheme}"; use http, https, socks5 or socks5h` }
  }
  if (url.hostname === "") return { ok: false, reason: "proxy URL has no host" }
  if (url.pathname !== "" && url.pathname !== "/") {
    return { ok: false, reason: "proxy URL must not contain a path" }
  }
  if (url.search !== "" || url.hash !== "") {
    return { ok: false, reason: "proxy URL must not contain a query or fragment" }
  }
  const port = url.port === "" ? DEFAULT_PORTS[scheme as ProxyScheme] : Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, reason: "proxy URL has an invalid port" }
  }
  const username = url.username === "" ? undefined : decodeURIComponent(url.username)
  const password = url.password === "" ? undefined : decodeURIComponent(url.password)
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  const credentials = username === undefined ? "" : `${username}${password === undefined ? "" : `:${password}`}@`
  const normalized = `${scheme}://${credentials}${url.hostname}:${port}`
  return { ok: true, proxy: { scheme: scheme as ProxyScheme, host, port, username, password, url: normalized } }
}

export function redactProxy(value: string): string {
  try {
    const url = new URL(value)
    if (url.password !== "") url.password = "***"
    return url.toString().replace(/\/$/, "")
  } catch {
    return "<invalid proxy url>"
  }
}

/**
 * Matches a host against NO_PROXY-style patterns.
 *
 * `*` matches everything, a leading dot matches the domain and its subdomains,
 * and an optional `:port` restricts the match to that port. A bare domain also
 * matches its subdomains, like curl.
 */
export function matchesNoProxy(host: string, port: number, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false
  const target = host.toLowerCase().replace(/^\[|\]$/g, "")
  for (const raw of patterns) {
    for (const entry of raw.split(",")) {
      const pattern = entry.trim().toLowerCase()
      if (pattern === "") continue
      if (pattern === "*") return true
      const [name, portText] = splitHostPort(pattern)
      if (portText !== undefined && portText !== String(port)) continue
      if (name === target) return true
      if (name.startsWith(".")) {
        if (target.endsWith(name) || target === name.slice(1)) return true
        continue
      }
      if (target.endsWith(`.${name}`)) return true
    }
  }
  return false
}

function splitHostPort(value: string): [string, string | undefined] {
  if (value.startsWith("[")) {
    const end = value.indexOf("]")
    if (end !== -1) {
      const host = value.slice(1, end)
      const rest = value.slice(end + 1)
      return [host, rest.startsWith(":") ? rest.slice(1) : undefined]
    }
  }
  const colon = value.lastIndexOf(":")
  if (colon > 0 && /^\d+$/.test(value.slice(colon + 1))) return [value.slice(0, colon), value.slice(colon + 1)]
  return [value, undefined]
}

export function resolveProxy(config: ProxyConfig | undefined, target: { providerID?: string; url: string }): string | undefined {
  if (!config?.enabled) return undefined
  let url: URL
  try {
    url = new URL(target.url)
  } catch {
    return undefined
  }
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port)
  if (matchesNoProxy(url.hostname, port, config.noProxy)) return undefined

  const override = target.providerID === undefined ? undefined : config.providers?.[target.providerID]?.trim()
  if (override) return override
  if (url.protocol === "https:" && config.https) return config.https
  if (url.protocol === "http:" && config.http) return config.http
  return config.socks5
}

/** Environment variables understood by Bun's fetch and most HTTP clients. */
export function proxyEnvironment(
  config: ProxyConfig | undefined,
  base: { noProxy?: readonly string[] } = {},
): Record<string, string> {
  if (!config?.enabled) return {}
  const env: Record<string, string> = {}
  if (config.http) env.HTTP_PROXY = config.http
  if (config.https) env.HTTPS_PROXY = config.https
  if (config.socks5) env.ALL_PROXY = config.socks5
  const noProxy = [...(base.noProxy ?? []), ...(config.noProxy ?? [])].filter((entry) => entry.trim() !== "")
  if (noProxy.length > 0) env.NO_PROXY = noProxy.join(",")
  return env
}

/** Fetch init for runtimes that accept a `proxy` option (Bun does). */
export function fetchProxyInit(proxy: string | undefined): Record<string, unknown> {
  return proxy === undefined ? {} : { proxy }
}

export function validateProxy(config: ProxyConfig | undefined): string[] {
  if (!config?.enabled) return []
  const problems: string[] = []
  for (const key of ["http", "https", "socks5"] as const) {
    const value = config[key]
    if (value === undefined) continue
    const result = parseProxy(value)
    if (!result.ok) problems.push(`${key}: ${result.reason}`)
  }
  for (const [provider, value] of Object.entries(config.providers ?? {})) {
    const result = parseProxy(value)
    if (!result.ok) problems.push(`providers.${provider}: ${result.reason}`)
  }
  if (config.connectTimeoutMs !== undefined && config.connectTimeoutMs <= 0) {
    problems.push("connectTimeoutMs must be positive")
  }
  if (config.requestTimeoutMs !== undefined && config.requestTimeoutMs <= 0) {
    problems.push("requestTimeoutMs must be positive")
  }
  return problems
}
