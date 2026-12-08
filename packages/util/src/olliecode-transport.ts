
// Raw HTTP/1.1 transport for olliEcode.
//
// One request = one connection. There is deliberately no pool, no keep-alive
// reuse and no HTTP/2: every attempt gets a fresh dial and a fresh TLS
// handshake, which is what makes per-attempt Tor circuit rotation meaningful.
//
// The six stages are explicit in `request()`:
//   1. dial           direct / HTTP CONNECT / SOCKS4a / SOCKS5 / SOCKS5 over Tor
//   2. TLS handshake  BoringSSL via node:tls, Bun-shaped cipher list
//   3. write          request line + headers + body on that TLS connection
//   4. read headers   under a deadline that also covers dial and handshake
//   5. body           streamed with the deadline removed, so SSE works
//   6. close          socket destroyed on body end, body cancel or abort
//
// Certificate verification is strict unless the caller passes an explicit
// `tls.rejectUnauthorized: false` (tests only). There is no environment flag
// that silently disables it.

import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { connect as netConnect, isIP, type Socket } from "node:net"
import { homedir } from "node:os"
import { join as pathJoin } from "node:path"
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls"

export type TransportErrorCode =
  | "aborted"
  | "dial"
  | "proxy"
  | "proxy-auth"
  | "tls"
  | "headers-timeout"
  | "head-too-large"
  | "protocol"
  | "body-truncated"
  | "encoding"

export class TransportError extends Error {
  readonly code: TransportErrorCode
  constructor(code: TransportErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "TransportError"
    this.code = code
  }
}

export type Target = {
  host: string
  port: number
  tls: boolean
  /** SNI name. Left undefined for IP literals (RFC 6066 forbids an IP SNI). */
  servername?: string
}

export type RotateResult = { ok: boolean; detail: string }

export interface Egress {
  readonly label: string
  dial(target: Target, signal: AbortSignal): Promise<Socket>
  /** Rotate the egress path for the next dial. Tor sends SIGNAL NEWNYM. */
  rotate?(): Promise<RotateResult>
}

export type Http1Request = {
  url: string
  method: string
  /** Flat pairs keep ordering and duplicates, which a Headers object loses. */
  headers: [string, string][]
  body?: Buffer | null
  signal?: AbortSignal
  /** Covers dial + TLS + response head only. Body reads are unbounded. */
  headersTimeoutMs?: number
  maxHeadBytes?: number
  /** Tests use a local self-signed server; production must keep this strict. */
  tls?: {
    ca?: ConnectionOptions["ca"]
    rejectUnauthorized?: boolean
  }
  log?: (line: string) => void
}

export type Http1Response = {
  status: number
  statusText: string
  headers: [string, string][]
  body: ReadableStream<Uint8Array> | null
  /** Bytes read on the wire before any decoding, for diagnostics. */
  bodyFraming: "none" | "length" | "chunked" | "close"
}

const DEFAULT_HEADERS_TIMEOUT_MS = 30_000
const DEFAULT_MAX_HEAD_BYTES = 256 * 1024
const HANDSHAKE_BUFFER_LIMIT = 256 * 1024

// Bun's fetch offers this TLS 1.2 list, in this order, after the three TLS 1.3
// suites that BoringSSL always places first:
//   1301 1302 1303 c02b c02f c02c c030 cca9 cca8 c009 c013 c00a c014
//   009c 009d 002f 0035
// node:tls in Bun normally offers c02f before c02b and adds c027. Pinning the
// list removes both differences. BoringSSL extensions node:tls cannot add are
// status_request (5) and signed_certificate_timestamp (18); see OLLIECODE.md.
const BUN_TLS12_CIPHERS = [
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
  "ECDHE-ECDSA-AES128-SHA",
  "ECDHE-RSA-AES128-SHA",
  "ECDHE-ECDSA-AES256-SHA",
  "ECDHE-RSA-AES256-SHA",
  "AES128-GCM-SHA256",
  "AES256-GCM-SHA384",
  "AES128-SHA",
  "AES256-SHA",
].join(":")

export const TLS_CIPHERS = BUN_TLS12_CIPHERS

// ---------------------------------------------------------------------------
// Signals and timers

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  return new TransportError("aborted", "request aborted")
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal))
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal!))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function openTcp(host: string, port: number, signal: AbortSignal, label: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortReason(signal))
    const sock = netConnect({ host, port })
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      sock.removeListener("connect", onConnect)
      sock.removeListener("error", onError)
      fn()
    }
    const onAbort = () => {
      sock.destroy()
      done(() => reject(abortReason(signal)))
    }
    const onConnect = () => done(() => resolve(sock))
    const onError = (error: Error) => done(() => reject(new TransportError("dial", `${label}: ${error.message}`, { cause: error })))
    signal.addEventListener("abort", onAbort, { once: true })
    sock.once("connect", onConnect)
    sock.once("error", onError)
  })
}

// ---------------------------------------------------------------------------
// Byte reader used only during the proxy handshake and response head. Once
// the head is parsed the socket is paused, the reader is disposed and the body
// stream takes over the raw socket.

type Reader = {
  readExactly(n: number): Promise<Buffer>
  readUntil(delimiter: Buffer, max: number): Promise<Buffer>
  readHead(max: number): Promise<Buffer>
  rest(): Buffer
  dispose(): void
}

function readerFor(sock: Socket, signal: AbortSignal): Reader {
  let buffered: Buffer = Buffer.alloc(0)
  let ended = false
  let failure: Error | null = null
  let wake: (() => void) | null = null
  let disposed = false

  const wakeUp = () => {
    const fn = wake
    wake = null
    fn?.()
  }
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk])
    if (buffered.length > HANDSHAKE_BUFFER_LIMIT) {
      failure = new TransportError("protocol", "handshake buffer exceeded limit")
      sock.destroy()
    }
    wakeUp()
  }
  const onEnd = () => {
    ended = true
    wakeUp()
  }
  const onError = (error: Error) => {
    failure = error
    wakeUp()
  }
  const onAbort = () => {
    failure = abortReason(signal)
    sock.destroy()
    wakeUp()
  }

  sock.on("data", onData)
  sock.once("end", onEnd)
  sock.once("error", onError)
  sock.once("close", onEnd)
  signal.addEventListener("abort", onAbort, { once: true })

  const wait = () =>
    new Promise<void>((resolve) => {
      wake = resolve
      if (ended || failure) wakeUp()
    })

  const ensure = () => {
    if (failure) throw failure
    if (signal.aborted) throw abortReason(signal)
  }

  return {
    async readExactly(n) {
      while (buffered.length < n) {
        ensure()
        if (ended) throw new TransportError("protocol", `unexpected EOF while reading ${n} bytes`)
        await wait()
      }
      ensure()
      const out = buffered.subarray(0, n)
      buffered = buffered.subarray(n)
      return out
    },
    async readUntil(delimiter, max) {
      for (;;) {
        ensure()
        const index = buffered.indexOf(delimiter)
        if (index >= 0) {
          const out = buffered.subarray(0, index)
          buffered = buffered.subarray(index + delimiter.length)
          return out
        }
        if (buffered.length > max) throw new TransportError("protocol", `handshake reply exceeded ${max} bytes`)
        if (ended) throw new TransportError("protocol", "unexpected EOF before handshake terminator")
        await wait()
      }
    },
    async readHead(max) {
      const crlf = Buffer.from("\r\n\r\n")
      const lf = Buffer.from("\n\n")
      for (;;) {
        ensure()
        const a = buffered.indexOf(crlf)
        const b = buffered.indexOf(lf)
        let index = -1
        let separator = 0
        if (a >= 0 && (b < 0 || a <= b)) {
          index = a
          separator = crlf.length
        } else if (b >= 0) {
          index = b
          separator = lf.length
        }
        if (index >= 0) {
          const out = buffered.subarray(0, index)
          buffered = buffered.subarray(index + separator)
          return out
        }
        if (buffered.length > max) throw new TransportError("head-too-large", `response head exceeded ${max} bytes`)
        if (ended) {
          if (buffered.length === 0) throw new TransportError("protocol", "connection closed before response head")
          throw new TransportError("protocol", "connection closed inside response head")
        }
        await wait()
      }
    },
    rest() {
      const out = buffered
      buffered = Buffer.alloc(0)
      return out
    },
    dispose() {
      if (disposed) return
      disposed = true
      signal.removeEventListener("abort", onAbort)
      sock.removeListener("data", onData)
      sock.removeListener("end", onEnd)
      sock.removeListener("error", onError)
      sock.removeListener("close", onEnd)
      wakeUp()
    },
  }
}

// ---------------------------------------------------------------------------
// Proxy dialects. Each returns a raw socket already tunneled to <host>:<port>.

function portBytes(port: number): Buffer {
  return Buffer.from([(port >> 8) & 0xff, port & 0xff])
}

function proxyUrl(proxy: URL): { host: string; port: number } {
  const tlsProxy = proxy.protocol === "https:"
  return {
    host: proxy.hostname.replace(/^\[|\]$/g, ""),
    port: Number(proxy.port || (tlsProxy ? 443 : 1080)),
  }
}

async function socks5Dial(proxy: URL, target: Target, signal: AbortSignal): Promise<Socket> {
  const { host, port } = proxyUrl(proxy)
  const sock = await openTcp(host, port, signal, `socks5 ${host}:${port}`)
  const reader = readerFor(sock, signal)
  try {
    const username = decodeURIComponent(proxy.username)
    const password = decodeURIComponent(proxy.password)
    const useAuth = username.length > 0
    const methods = useAuth ? [0x00, 0x02] : [0x00]
    sock.write(Buffer.from([0x05, methods.length, ...methods]))

    const greeting = await reader.readExactly(2)
    if (greeting[0] !== 0x05) throw new TransportError("proxy", `socks5: bad version ${greeting[0]}`)
    const method = greeting[1]
    if (method === 0xff) throw new TransportError("proxy-auth", "socks5: no acceptable authentication method")
    if (method === 0x02) {
      if (!useAuth) throw new TransportError("proxy-auth", "socks5: proxy requires username/password")
      const user = Buffer.from(username, "utf8")
      const pass = Buffer.from(password, "utf8")
      if (user.length > 255 || pass.length > 255) throw new TransportError("proxy-auth", "socks5: credentials too long")
      sock.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
      const auth = await reader.readExactly(2)
      if (auth[0] !== 0x01 || auth[1] !== 0x00) throw new TransportError("proxy-auth", "socks5: authentication rejected")
    } else if (method !== 0x00) {
      throw new TransportError("proxy", `socks5: unsupported method ${method}`)
    }

    const hostBytes = Buffer.from(target.host, "utf8")
    if (hostBytes.length === 0 || hostBytes.length > 255) throw new TransportError("proxy", "socks5: invalid target host")
    sock.write(
      Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBytes(target.port)]),
    )

    const reply = await reader.readExactly(4)
    if (reply[0] !== 0x05) throw new TransportError("proxy", `socks5: bad reply version ${reply[0]}`)
    if (reply[1] !== 0x00) throw new TransportError("proxy", `socks5: CONNECT rejected (rep=${reply[1]})`)
    const atyp = reply[3]
    if (atyp === 0x01) await reader.readExactly(4)
    else if (atyp === 0x04) await reader.readExactly(16)
    else if (atyp === 0x03) {
      const length = (await reader.readExactly(1))[0]
      await reader.readExactly(length)
    } else throw new TransportError("proxy", `socks5: unknown address type ${atyp}`)
    await reader.readExactly(2)

    const leftover = reader.rest()
    reader.dispose()
    if (leftover.length > 0) sock.unshift(leftover)
    return sock
  } catch (error) {
    reader.dispose()
    sock.destroy()
    throw error
  }
}

async function socks4aDial(proxy: URL, target: Target, signal: AbortSignal): Promise<Socket> {
  const { host, port } = proxyUrl(proxy)
  const sock = await openTcp(host, port, signal, `socks4a ${host}:${port}`)
  const reader = readerFor(sock, signal)
  try {
    const user = Buffer.from(decodeURIComponent(proxy.username) || "opencode", "utf8")
    const hostBytes = Buffer.from(target.host, "utf8")
    sock.write(
      Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBytes(target.port),
        Buffer.from([0x00, 0x00, 0x00, 0x01]), // 0.0.0.x signals SOCKS4a
        user,
        Buffer.from([0x00]),
        hostBytes,
        Buffer.from([0x00]),
      ]),
    )
    const reply = await reader.readExactly(8)
    if (reply[0] !== 0x00) throw new TransportError("proxy", `socks4a: bad reply version ${reply[0]}`)
    if (reply[1] !== 0x5a) throw new TransportError("proxy", `socks4a: CONNECT rejected (code=${reply[1]})`)
    const leftover = reader.rest()
    reader.dispose()
    if (leftover.length > 0) sock.unshift(leftover)
    return sock
  } catch (error) {
    reader.dispose()
    sock.destroy()
    throw error
  }
}

async function httpConnectDial(proxy: URL, target: Target, signal: AbortSignal): Promise<Socket> {
  const { host, port } = proxyUrl(proxy)
  const tcp = await openTcp(host, port, signal, `http-connect ${host}:${port}`)
  // An https:// proxy speaks TLS before the CONNECT exchange. The tunneled
  // target handshake happens on top of that, so this is a TLS-in-TLS stack.
  const sock =
    proxy.protocol === "https:"
      ? await new Promise<Socket>((resolve, reject) => {
          const tls = tlsConnect({
            socket: tcp,
            servername: isIP(host) === 0 ? host : undefined,
            ALPNProtocols: ["http/1.1"],
            rejectUnauthorized: true,
          })
          const onSecure = () => {
            tls.removeListener("error", onError)
            resolve(tls)
          }
          const onError = (error: Error) => {
            tcp.destroy()
            reject(new TransportError("proxy", `https proxy handshake failed: ${error.message}`, { cause: error }))
          }
          tls.once("secureConnect", onSecure)
          tls.once("error", onError)
        })
      : tcp
  const reader = readerFor(sock, signal)
  try {
    const authority = `${target.host}:${target.port}`
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
    const username = decodeURIComponent(proxy.username)
    const password = decodeURIComponent(proxy.password)
    if (username.length > 0) {
      const token = Buffer.from(`${username}:${password}`, "utf8").toString("base64")
      lines.push(`Proxy-Authorization: Basic ${token}`)
    }
    lines.push("Proxy-Connection: keep-alive", "", "")
    sock.write(lines.join("\r\n"))
    const head = (await reader.readUntil(Buffer.from("\r\n\r\n"), 32 * 1024)).toString("utf8")
    const statusLine = head.split(/\r?\n/).find((line) => /^HTTP\/\d/.test(line)) ?? ""
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine)
    if (!match) throw new TransportError("proxy", "http-connect: missing status line")
    const status = Number(match[1])
    if (status === 407) throw new TransportError("proxy-auth", "http-connect: proxy authentication required")
    if (status < 200 || status >= 300) throw new TransportError("proxy", `http-connect: refused with ${status}`)
    const leftover = reader.rest()
    reader.dispose()
    if (leftover.length > 0) sock.unshift(leftover)
    return sock
  } catch (error) {
    reader.dispose()
    sock.destroy()
    throw error
  }
}

// ---------------------------------------------------------------------------
// Egress implementations and environment detection

export class DirectEgress implements Egress {
  readonly label = "direct"
  dial(target: Target, signal: AbortSignal): Promise<Socket> {
    return openTcp(target.host, target.port, signal, `direct ${target.host}:${target.port}`)
  }
}

export class ProxyEgress implements Egress {
  readonly label: string
  readonly proxy: URL
  readonly kind: "http" | "socks4a" | "socks5"
  constructor(kind: "http" | "socks4a" | "socks5", proxy: URL, label?: string) {
    this.kind = kind
    this.proxy = proxy
    this.label = label ?? `${kind} ${proxy.hostname}:${proxy.port || ""}`
  }
  dial(target: Target, signal: AbortSignal): Promise<Socket> {
    if (this.kind === "http") return httpConnectDial(this.proxy, target, signal)
    if (this.kind === "socks4a") return socks4aDial(this.proxy, target, signal)
    return socks5Dial(this.proxy, target, signal)
  }
}

export class TorEgress extends ProxyEgress {
  private epoch = 0
  private readonly control: TorControl
  constructor(proxy: URL, control: TorControl) {
    super("socks5", proxy, `tor ${proxy.hostname}:${proxy.port}`)
    this.control = control
  }
  override async dial(target: Target, signal: AbortSignal): Promise<Socket> {
    // Tor treats SOCKS5 credentials as stream-isolation tokens, so a fresh
    // username forces a fresh circuit even before NEWNYM lands. A fresh
    // credential per dial is the cheapest way to keep attempts independent.
    this.epoch += 1
    const isolated = new URL(this.proxy.toString())
    isolated.username = `oc-${this.epoch}-${randomBytes(6).toString("hex")}`
    isolated.password = randomBytes(9).toString("hex")
    return socks5Dial(isolated, target, signal)
  }
  async rotate(): Promise<RotateResult> {
    this.epoch += 1
    return signalNewNym(this.control)
  }
}

type TorControl = {
  host: string
  port: number
  password?: string
  cookiePath?: string
}

export type DetectEgressOptions = {
  env?: Record<string, string | undefined>
  log?: (line: string) => void
}

function firstEnv(env: Record<string, string | undefined>, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]
    if (value && value.trim().length > 0) return value.trim()
  }
  return undefined
}

function loopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]"
}

export function detectEgress(options: DetectEgressOptions = {}): Egress {
  const env = options.env ?? process.env
  const log = options.log ?? (() => {})
  const torAllowed = env.OLLIECODE_FORCE_TOR === "1" || env.OLLIECODE_EGRESS === "tor"
  const raw = firstEnv(env, ["OLLIECODE_PROXY", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"])

  if (env.OLLIECODE_EGRESS === "direct") {
    log("egress: direct (explicit)")
    return new DirectEgress()
  }

  if (torAllowed) {
    const host = env.OLLIECODE_TOR_HOST?.trim() || "127.0.0.1"
    const port = Number(env.OLLIECODE_TOR_SOCKS_PORT || 9150)
    const controlPort = Number(env.OLLIECODE_TOR_CONTROL_PORT || 9151)
    const dataDir =
      env.OLLIECODE_TOR_DATA_DIR ||
      pathJoin(env.XDG_DATA_HOME || pathJoin(homedir(), ".local", "share"), "opencode", "tor", "tordata")
    const proxy = new URL(`socks5h://${loopback(host) ? "127.0.0.1" : host}:${port}`)
    log(`egress: tor ${host}:${port} control=${controlPort}`)
    return new TorEgress(proxy, {
      host,
      port: controlPort,
      password: env.OLLIECODE_TOR_CONTROL_PASSWORD || env.OLLIECODE_TOR_PASSWORD,
      cookiePath: pathJoin(dataDir, "control_auth_cookie"),
    })
  }

  if (raw) {
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      log(`egress: ignoring malformed proxy URL`)
      return new DirectEgress()
    }
    const explicit = env.OLLIECODE_EGRESS
    const scheme = explicit === "http" || explicit === "socks4a" || explicit === "socks5" ? explicit : parsed.protocol.replace(":", "")
    const kind =
      scheme === "socks4a" || scheme === "socks4"
        ? "socks4a"
        : scheme === "socks5" || scheme === "socks5h" || scheme === "socks"
          ? "socks5"
          : "http"
    log(`egress: ${kind} proxy ${parsed.hostname}:${parsed.port || ""}`)
    return new ProxyEgress(kind, parsed)
  }

  log("egress: direct")
  return new DirectEgress()
}

// Minimal Tor control client, used only to send SIGNAL NEWNYM. Password auth
// for remote daemons, control-cookie auth for loopback installs.
async function signalNewNym(control: TorControl): Promise<RotateResult> {
  let authenticate: string | null = null
  if (control.password) {
    const escaped = control.password.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
    authenticate = `AUTHENTICATE "${escaped}"`
  } else if (loopback(control.host) && control.cookiePath) {
    try {
      authenticate = `AUTHENTICATE ${readFileSync(control.cookiePath).toString("hex")}`
    } catch {
      return { ok: false, detail: `tor: cannot read control cookie at ${control.cookiePath}` }
    }
  }
  if (!authenticate) return { ok: false, detail: "tor: no control credentials" }

  return new Promise<RotateResult>((resolve) => {
    const socket = netConnect({ host: control.host, port: control.port })
    let output = ""
    let acknowledged = 0
    let settled = false
    const finish = (result: RotateResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    const timer = setTimeout(() => finish({ ok: false, detail: "tor: control timeout" }), 3_000)
    socket.setEncoding("utf8")
    socket.once("connect", () => {
      socket.write(`${authenticate}\r\nSIGNAL NEWNYM\r\nQUIT\r\n`)
    })
    socket.on("data", (chunk) => {
      output += chunk
      for (const line of String(chunk).split(/\r?\n/)) {
        if (/^250[ -]/.test(line)) acknowledged += 1
        if (/^5\d\d /.test(line)) finish({ ok: false, detail: line.trim() })
      }
      // AUTHENTICATE and SIGNAL NEWNYM both answer 250; QUIT's answer is not
      // needed to know the circuit change was accepted.
      if (acknowledged >= 2) {
        setTimeout(() => finish({ ok: true, detail: output.trim().slice(0, 300) }), 150)
      }
    })
    socket.once("error", (error) => finish({ ok: false, detail: `tor: ${error.message}` }))
    socket.once("close", () =>
      finish(
        acknowledged >= 2
          ? { ok: true, detail: output.trim().slice(0, 300) }
          : { ok: false, detail: output.trim().slice(0, 300) || "tor: control closed" },
      ),
    )
  })
}

// ---------------------------------------------------------------------------
// Request serialisation

const HOP_BY_HOP = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

function checkHeader(name: string, value: string): void {
  if (!name || /[\r\n\0]/.test(name)) throw new TransportError("protocol", `invalid request header name: ${JSON.stringify(name)}`)
  if (/[\r\n\0]/.test(value)) throw new TransportError("protocol", `invalid value for request header ${name}`)
}

const METHOD_TOKEN = /^[A-Z!#$%&'*+\-.^_`|~0-9]+$/

export function buildRequest(
  url: URL,
  method: string,
  headers: [string, string][],
  body: Buffer | null,
): { head: Buffer; body: Buffer | null } {
  const verb = method.toUpperCase()
  if (!METHOD_TOKEN.test(verb)) throw new TransportError("protocol", `invalid method: ${JSON.stringify(method)}`)
  const path = `${url.pathname || "/"}${url.search}`
  const lines = [`${verb} ${path} HTTP/1.1`, `Host: ${url.host}`]

  const seen = new Set<string>()
  for (const [rawName, rawValue] of headers) {
    const name = rawName.trim()
    const value = rawValue.trim()
    const key = name.toLowerCase()
    if (HOP_BY_HOP.has(key) || key === "accept-encoding") continue
    if (key === "host") continue
    checkHeader(name, value)
    // Keep duplicates the caller intended (Set-Cookie is a response header,
    // but some SDK paths send repeated x-stainless-* headers).
    lines.push(`${name}: ${value}`)
    seen.add(key)
  }

  // Identity is deliberate: the transport has no streaming decompressor on
  // the hot path, and a mis-advertised gzip body would break SSE parsing.
  lines.push("Accept-Encoding: identity")
  if (body !== null) lines.push(`Content-Length: ${body.length}`)
  else if (!["GET", "HEAD", "DELETE", "OPTIONS", "TRACE"].includes(verb)) lines.push("Content-Length: 0")
  lines.push("Connection: close", "", "")
  return { head: Buffer.from(lines.join("\r\n"), "utf8"), body }
}

// ---------------------------------------------------------------------------
// Response parsing

export type ParsedHead = { status: number; statusText: string; headers: [string, string][] }

export function parseHead(bytes: Buffer): ParsedHead {
  const text = bytes.toString("utf8")
  const lines = text.split(/\r?\n/)
  let status = 0
  let statusText = ""
  let statusIndex = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/.exec(lines[i])
    if (match) {
      status = Number(match[1])
      statusText = (match[2] ?? "").trim()
      statusIndex = i
      break
    }
  }
  if (statusIndex < 0) throw new TransportError("protocol", "response head has no status line")
  const headers: [string, string][] = []
  for (let i = statusIndex + 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (name) headers.push([name, value])
  }
  return { status, statusText, headers }
}

export function headerValue(headers: [string, string][], name: string): string | undefined {
  const target = name.toLowerCase()
  for (const [key, value] of headers) if (key.toLowerCase() === target) return value
  return undefined
}

export function parseRetryAfter(headers: [string, string][], now = Date.now()): number | null {
  const raw = headerValue(headers, "retry-after")
  if (raw === undefined) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000))
  const date = Date.parse(raw)
  if (Number.isFinite(date)) return Math.max(0, date - now)
  return null
}

// ---------------------------------------------------------------------------
// Body streaming

type Framing =
  | { kind: "none" }
  | { kind: "length"; length: number }
  | { kind: "chunked" }
  | { kind: "close" }

function framingFor(status: number, method: string, headers: [string, string][]): Framing {
  if (method.toUpperCase() === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200)) {
    return { kind: "none" }
  }
  const transfer = headerValue(headers, "transfer-encoding")?.toLowerCase()
  if (transfer && transfer.split(",").map((v) => v.trim()).includes("chunked")) return { kind: "chunked" }
  const length = headerValue(headers, "content-length")
  if (length !== undefined) {
    const value = Number(length)
    if (!Number.isFinite(value) || value < 0) throw new TransportError("protocol", `invalid content-length: ${length}`)
    return { kind: "length", length: Math.floor(value) }
  }
  return { kind: "close" }
}

function createBodyStream(
  sock: Socket,
  leftover: Buffer,
  framing: Framing,
  onSettled: () => void,
): ReadableStream<Uint8Array> | null {
  if (framing.kind === "none" || (framing.kind === "length" && framing.length === 0)) {
    onSettled()
    return null
  }

  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
  let done = false
  let paused = false
  let pullWait: (() => void) | null = null
  let remaining = framing.kind === "length" ? framing.length : null
  let pending: Buffer = Buffer.alloc(0)
  let chunkState: "size" | "data" | "crlf" | "trailers" = "size"
  let chunkRemaining = 0

  const cleanup = () => {
    sock.removeListener("data", onData)
    sock.removeListener("end", onEnd)
    sock.removeListener("error", onError)
    sock.removeListener("close", onClose)
    onSettled()
  }

  const settle = (error?: Error) => {
    if (done) return
    done = true
    cleanup()
    const wait = pullWait
    pullWait = null
    wait?.()
    if (!controllerRef) return
    try {
      if (error) controllerRef.error(error)
      else controllerRef.close()
    } catch {
      /* consumer gone */
    }
  }

  const emit = (chunk: Uint8Array) => {
    if (chunk.length === 0 || done || !controllerRef) return
    try {
      controllerRef.enqueue(chunk)
    } catch {
      settle(new TransportError("aborted", "body consumer detached"))
      return
    }
    const wait = pullWait
    pullWait = null
    wait?.()
    if ((controllerRef.desiredSize ?? 0) <= 0) {
      paused = true
      sock.pause()
    }
  }

  const feedChunked = (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
    for (;;) {
      if (done) return
      if (chunkState === "size") {
        const index = pending.indexOf("\r\n")
        if (index < 0) {
          if (pending.length > 1024) settle(new TransportError("protocol", "chunk size line too long"))
          return
        }
        const line = pending.subarray(0, index).toString("ascii").split(";")[0].trim()
        pending = pending.subarray(index + 2)
        if (!/^[0-9a-fA-F]{1,16}$/.test(line)) {
          settle(new TransportError("protocol", `invalid chunk size: ${JSON.stringify(line)}`))
          return
        }
        const size = Number.parseInt(line, 16)
        if (size === 0) chunkState = "trailers"
        else {
          chunkRemaining = size
          chunkState = "data"
        }
      }
      if (chunkState === "data") {
        if (pending.length === 0) return
        const take = Math.min(pending.length, chunkRemaining)
        emit(pending.subarray(0, take))
        pending = pending.subarray(take)
        chunkRemaining -= take
        if (chunkRemaining === 0) chunkState = "crlf"
        if (pending.length === 0) return
      }
      if (chunkState === "crlf") {
        if (pending.length < 2) return
        if (pending[0] !== 13 || pending[1] !== 10) {
          settle(new TransportError("protocol", "chunk data not followed by CRLF"))
          return
        }
        pending = pending.subarray(2)
        chunkState = "size"
        continue
      }
      if (chunkState === "trailers") {
        const index = pending.indexOf("\r\n")
        if (index < 0) {
          if (pending.length > 64 * 1024) settle(new TransportError("protocol", "chunk trailers too long"))
          return
        }
        const line = pending.subarray(0, index).toString("ascii")
        pending = pending.subarray(index + 2)
        if (line === "") {
          settle()
          return
        }
      }
    }
  }

  const feedLength = (chunk: Buffer) => {
    let next = chunk
    if (remaining !== null) {
      if (next.length > remaining) next = next.subarray(0, remaining)
      remaining -= next.length
    }
    emit(next)
    if (remaining === 0) settle()
  }

  const feed = (chunk: Buffer) => {
    if (done) return
    if (framing.kind === "chunked") feedChunked(chunk)
    else if (framing.kind === "length") feedLength(chunk)
    else emit(chunk)
  }

  const onData = (chunk: Buffer) => feed(chunk)
  const onEnd = () => {
    if (framing.kind === "chunked") settle(new TransportError("body-truncated", "chunked body ended early"))
    else if (framing.kind === "length" && remaining !== 0)
      settle(new TransportError("body-truncated", `body ended ${remaining} bytes early`))
    else settle()
  }
  const onError = (error: Error) => settle(error)
  const onClose = () => {
    if (done) return
    if (framing.kind === "close") settle()
    else if (framing.kind === "length" && remaining !== 0)
      settle(new TransportError("body-truncated", `connection closed ${remaining} bytes early`))
    else settle(new TransportError("protocol", "connection closed before body completed"))
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
      sock.on("data", onData)
      sock.once("end", onEnd)
      sock.once("error", onError)
      sock.once("close", onClose)
      if (leftover.length > 0) feed(leftover)
      if (sock.readableEnded) onEnd()
      else if (sock.destroyed) settle(new TransportError("protocol", "connection closed before body completed"))
    },
    pull() {
      if (paused) {
        paused = false
        sock.resume()
      }
      if (done) return
      return new Promise<void>((resolve) => {
        pullWait = resolve
      })
    },
    cancel() {
      done = true
      cleanup()
      sock.destroy()
    },
  })
}

// Normalise response headers for a web `Response`: drop framing headers that
// describe the wire encoding rather than the payload.
function responseHeaders(headers: [string, string][]): [string, string][] {
  const drop = new Set(["connection", "content-length", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade"])
  return headers.filter(([name]) => !drop.has(name.toLowerCase()))
}

// ---------------------------------------------------------------------------
// The one public entry point

export type TransportLog = (line: string) => void

export async function request(options: Http1Request & { egress: Egress }): Promise<Http1Response> {
  const url = new URL(options.url)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TransportError("protocol", `unsupported protocol ${url.protocol}`)
  }
  const isTls = url.protocol === "https:"
  const host = url.hostname.replace(/^\[|\]$/g, "")
  const port = Number(url.port || (isTls ? 443 : 80))
  const target: Target = {
    host,
    port,
    tls: isTls,
    servername: isIP(host) === 0 ? host : undefined,
  }

  const timeoutMs = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS
  const maxHead = options.maxHeadBytes ?? DEFAULT_MAX_HEAD_BYTES
  const controller = new AbortController()
  let settled = false
  let raw: Socket | null = null
  let conn: Socket | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const log = options.log ?? (() => {})

  const onOuterAbort = () => controller.abort(abortReason(options.signal!))
  if (options.signal) {
    if (options.signal.aborted) controller.abort(abortReason(options.signal))
    else options.signal.addEventListener("abort", onOuterAbort, { once: true })
  }

  const destroy = () => {
    try {
      conn?.destroy()
    } catch {
      /* ignore */
    }
    try {
      raw?.destroy()
    } catch {
      /* ignore */
    }
  }

  const onTimeout = () => {
    if (settled) return
    const error = new TransportError("headers-timeout", `no response head after ${timeoutMs}ms`)
    controller.abort(error)
    destroy()
  }
  timer = setTimeout(onTimeout, timeoutMs)
  controller.signal.addEventListener("abort", destroy, { once: true })

  const cleanup = () => {
    settled = true
    if (timer) clearTimeout(timer)
    timer = null
    options.signal?.removeEventListener("abort", onOuterAbort)
    controller.signal.removeEventListener("abort", destroy)
  }

  try {
    raw = await options.egress.dial(target, controller.signal)
    raw.setNoDelay(true)
    raw.setKeepAlive(false)

    let stream: Socket = raw
    if (isTls) {
      stream = await upgradeTls(raw, target, controller.signal, options.tls)
    }
    conn = stream

    const { head, body } = buildRequest(url, options.method, options.headers, options.body ?? null)
    stream.write(head)
    if (body && body.length > 0) stream.write(body)

    const reader = readerFor(stream, controller.signal)
    let parsed: ParsedHead
    let leftover: Buffer = Buffer.alloc(0)
    try {
      for (;;) {
        const bytes = await reader.readHead(maxHead)
        parsed = parseHead(bytes)
        if (parsed.status >= 100 && parsed.status < 200) continue
        break
      }
      stream.pause()
      leftover = reader.rest()
    } finally {
      reader.dispose()
    }

    cleanup()
    if (timer) clearTimeout(timer)
    timer = null

    const framing = framingFor(parsed.status, options.method, parsed.headers)
    const onBodyAbort = () => {
      try {
        stream.destroy()
      } catch {
        /* ignore */
      }
    }
    if (options.signal) options.signal.addEventListener("abort", onBodyAbort, { once: true })
    controller.signal.addEventListener("abort", onBodyAbort, { once: true })
    if (options.signal?.aborted) {
      onBodyAbort()
      throw abortReason(options.signal)
    }
    const bodyStream = createBodyStream(stream, leftover, framing, () => {
      options.signal?.removeEventListener("abort", onBodyAbort)
      controller.signal.removeEventListener("abort", onBodyAbort)
      try {
        stream.destroy()
      } catch {
        /* ignore */
      }
    })
    stream.resume()

    let decoded = bodyStream
    let headers = parsed.headers
    const encoding = headerValue(parsed.headers, "content-encoding")?.toLowerCase().trim()
    if (decoded && encoding && encoding !== "identity") {
      if (encoding === "gzip" || encoding === "x-gzip") {
        decoded = decoded.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
      } else if (encoding === "deflate") {
        decoded = decoded.pipeThrough(new DecompressionStream("deflate") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>)
      } else {
        onBodyAbort()
        throw new TransportError("encoding", `unsupported content-encoding ${encoding}`)
      }
      headers = parsed.headers.filter(([name]) => name.toLowerCase() !== "content-encoding")
    }

    log(`[transport] ${options.egress.label} ${options.method} ${url.host}${url.pathname} -> ${parsed.status} (${framing.kind})`)
    return {
      status: parsed.status,
      statusText: parsed.statusText,
      headers: responseHeaders(headers),
      body: decoded,
      bodyFraming: framing.kind,
    }
  } catch (error) {
    cleanup()
    destroy()
    if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason
    throw error
  }
}

function upgradeTls(
  socket: Socket,
  target: Target,
  signal: AbortSignal,
  tlsOptions: Http1Request["tls"],
): Promise<TLSSocket> {
  return new Promise<TLSSocket>((resolve, reject) => {
    if (signal.aborted) {
      socket.destroy()
      return reject(abortReason(signal))
    }
    const tls = tlsConnect({
      socket,
      servername: target.servername,
      ALPNProtocols: ["http/1.1"],
      rejectUnauthorized: tlsOptions?.rejectUnauthorized ?? true,
      // Bun's fetch sends status_request; node:tls only emits it when OCSP
      // stapling is requested. Pinning the cipher list without this leaves an
      // extension gap on the very first flight.
      requestOCSP: true,
      ca: tlsOptions?.ca,
      ciphers: BUN_TLS12_CIPHERS,
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.3",
    })
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      tls.removeListener("secureConnect", onSecure)
      tls.removeListener("error", onError)
      fn()
    }
    const onAbort = () => {
      tls.destroy()
      done(() => reject(abortReason(signal)))
    }
    const requireAuth = tlsOptions?.rejectUnauthorized ?? true
    const onSecure = () => {
      if (requireAuth && !tls.authorized) {
        const message = String(tls.authorizationError ?? "certificate verification failed")
        tls.destroy()
        done(() => reject(new TransportError("tls", `certificate rejected: ${message}`)))
        return
      }
      done(() => resolve(tls))
    }
    const onError = (error: Error) => done(() => reject(new TransportError("tls", `TLS handshake failed: ${error.message}`, { cause: error })))
    signal.addEventListener("abort", onAbort, { once: true })
    tls.once("secureConnect", onSecure)
    tls.once("error", onError)
  })
}

// ---------------------------------------------------------------------------
// Convenience wrapper used by the fetch override.

export function responseFromTransport(response: Http1Response): Response {
  const headers = new Headers()
  for (const [name, value] of response.headers) {
    try {
      headers.append(name, value)
    } catch {
      /* skip invalid header values */
    }
  }
  if (response.status === 204 || response.status === 304 || response.body === null) {
    return new Response(null, { status: response.status, statusText: response.statusText, headers })
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

export { sleep }
