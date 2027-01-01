import { isRecord } from "@opencode/util/record"

export interface ProxySource {
  readonly name: string
  readonly url: string
  readonly format: "json" | "text"
  readonly parse: (text: string) => string[]
}

const SOURCE_TIMEOUT_MS = 10_000
const SOURCE_CACHE_MS = 10 * 60_000
const CONFIGURED_PROXY_FANOUT = 8
const CONFIGURED_PROXY_NONCE = "{nonce}"
export const KILO_PROXY_USER_AGENT = "opencode-kilo-proxy/1.0"
export const KILO_PROXY_URLS_ENV = "KILO_PROXY_URLS"

export const KILO_PROXY_SOURCES: readonly ProxySource[] = [
  {
    name: "monosans",
    url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies.json",
    format: "json",
    parse: (text) => parseProxyJson(text, "monosans"),
  },
  {
    name: "proxifly",
    url: "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.json",
    format: "json",
    parse: (text) => parseProxyJson(text, "proxifly"),
  },
  {
    name: "proxyscrape",
    url: "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text",
    format: "text",
    parse: parseProxyText,
  },
  {
    name: "speedx",
    url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    format: "text",
    parse: parseProxyText,
  },
  {
    name: "proxy-list-download",
    url: "https://www.proxy-list.download/api/v1/get?type=http",
    format: "text",
    parse: parseProxyText,
  },
]

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function isPublicIPv4(host: string) {
  const match = IPV4.exec(host)
  if (!match) return false
  const octets = match.slice(1).map(Number)
  if (octets.some((octet) => octet < 0 || octet > 255)) return false
  const [a, b] = octets as [number, number, number, number]
  // Lists occasionally carry loopback, link-local or private addresses that can never reach the gateway.
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  return true
}

/** Normalizes an unauthenticated public HTTP(S) proxy address to `scheme://host:port`. */
export function normalizeProxy(value: string): string | undefined {
  const raw = value.trim()
  if (raw.length === 0 || raw.length > 128) return undefined
  const separator = raw.indexOf("://")
  let scheme = "http"
  let rest = raw
  if (separator !== -1) {
    scheme = raw.slice(0, separator).toLowerCase()
    if (scheme !== "http" && scheme !== "https") return undefined
    rest = raw.slice(separator + 3)
  }
  if (/[\s/@?#]/.test(rest)) return undefined
  const parts = rest.split(":")
  if (parts.length !== 2) return undefined
  const [host, portText] = parts as [string, string]
  if (!isPublicIPv4(host) || !/^\d{1,5}$/.test(portText)) return undefined
  const port = Number(portText)
  if (port < 1 || port > 65535) return undefined
  return `${scheme}://${host}:${port}`
}

function randomNonce() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16)
}

/**
 * Accepts an operator-configured proxy URL, allowing loopback hosts, credentials and `{nonce}` rotation tokens
 * that the public-list `normalizeProxy` deliberately rejects.
 */
export function normalizeConfiguredProxy(value: string): string | undefined {
  const raw = value.trim()
  if (raw.length === 0 || raw.length > 512 || /[\s\u0000-\u001f]/.test(raw)) return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (!url.hostname) return undefined
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) return undefined
  const auth = url.username ? `${url.username}${url.password ? `:${url.password}` : ""}@` : ""
  return `${url.protocol}//${auth}${url.host}`
}

/** Expands `{nonce}` tokens into distinct proxy URLs so one local entry can rotate across separate circuits. */
export function expandConfiguredProxies(
  raw: string,
  nonce: () => string = randomNonce,
  fanout = CONFIGURED_PROXY_FANOUT,
): string[] {
  const seen = new Set<string>()
  const proxies: string[] = []
  for (const entry of raw.split(/[,\n]/)) {
    const trimmed = entry.trim()
    if (trimmed.length === 0) continue
    const values = trimmed.includes(CONFIGURED_PROXY_NONCE)
      ? Array.from({ length: fanout }, () => trimmed.replaceAll(CONFIGURED_PROXY_NONCE, nonce()))
      : [trimmed]
    for (const value of values) {
      const proxy = normalizeConfiguredProxy(value)
      if (!proxy || seen.has(proxy)) continue
      seen.add(proxy)
      proxies.push(proxy)
    }
  }
  return proxies
}

/** Operator-configured proxies from `KILO_PROXY_URLS`, tried before the public pool without validation. */
export function loadConfiguredCandidates(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env[KILO_PROXY_URLS_ENV]
  if (!raw) return []
  return expandConfiguredProxies(raw)
}

export function parseProxyText(text: string): string[] {
  const seen = new Set<string>()
  const proxies: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const proxy = normalizeProxy(trimmed)
    if (!proxy || seen.has(proxy)) continue
    seen.add(proxy)
    proxies.push(proxy)
  }
  return proxies
}

const compareNumber = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0)

interface JsonProxy {
  readonly proxy: string
  readonly order: number
  readonly timeout: number
  readonly score: number
  readonly secure: boolean
}

export function parseProxyJson(text: string, source: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.proxies)
      ? parsed.proxies
      : []
  const items: JsonProxy[] = []
  entries.forEach((entry, order) => {
    if (!isRecord(entry) || entry.protocol !== "http") return
    const host =
      typeof entry.host === "string" ? entry.host : typeof entry.ip === "string" ? entry.ip : undefined
    const rawPort =
      typeof entry.port === "number" ? String(entry.port) : typeof entry.port === "string" ? entry.port : undefined
    if (!host || !rawPort) return
    const proxy = normalizeProxy(`${host}:${rawPort}`)
    if (!proxy) return
    items.push({
      proxy,
      order,
      timeout: typeof entry.timeout === "number" ? entry.timeout : Number.POSITIVE_INFINITY,
      score: typeof entry.score === "number" ? entry.score : Number.NEGATIVE_INFINITY,
      secure: entry.https === true,
    })
  })
  items.sort((a, b) => {
    if (source === "monosans") {
      const timeout = compareNumber(a.timeout, b.timeout)
      if (timeout !== 0) return timeout
    } else {
      const score = compareNumber(b.score, a.score)
      if (score !== 0) return score
      const secure = Number(b.secure) - Number(a.secure)
      if (secure !== 0) return secure
      const timeout = compareNumber(a.timeout, b.timeout)
      if (timeout !== 0) return timeout
    }
    return a.order - b.order
  })
  const seen = new Set<string>()
  const proxies: string[] = []
  for (const item of items) {
    if (seen.has(item.proxy)) continue
    seen.add(item.proxy)
    proxies.push(item.proxy)
  }
  return proxies
}

async function discard(response: Response) {
  try {
    await response.body?.cancel()
  } catch {}
}

async function fetchSource(
  fetchImpl: typeof globalThis.fetch,
  source: ProxySource,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const timeout = AbortSignal.timeout(SOURCE_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const response = await fetchImpl(source.url, {
      headers: {
        accept: source.format === "json" ? "application/json" : "text/plain",
        "user-agent": KILO_PROXY_USER_AGENT,
      },
      signal: combined,
    })
    if (!response.ok) {
      await discard(response)
      return []
    }
    return source.parse(await response.text())
  } catch {
    return []
  }
}

function interleave(lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>()
  const merged: string[] = []
  const longest = lists.reduce((max, list) => Math.max(max, list.length), 0)
  for (let index = 0; index < longest; index++) {
    for (const list of lists) {
      const proxy = list[index]
      if (!proxy || seen.has(proxy)) continue
      seen.add(proxy)
      merged.push(proxy)
    }
  }
  return merged
}

let cache: { readonly at: number; readonly candidates: readonly string[] } | undefined

/** Downloads the public HTTP proxy lists, caching the merged, source-balanced result for a few minutes. */
export async function loadDefaultCandidates(
  fetchImpl: typeof globalThis.fetch,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const now = Date.now()
  if (cache && now - cache.at < SOURCE_CACHE_MS) return cache.candidates
  const lists = await Promise.all(KILO_PROXY_SOURCES.map((source) => fetchSource(fetchImpl, source, signal)))
  const merged = interleave(lists)
  if (merged.length === 0) return cache?.candidates ?? []
  cache = { at: now, candidates: merged }
  return merged
}
