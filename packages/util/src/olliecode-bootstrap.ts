export * as OlliecodeBootstrap from "./olliecode-bootstrap.js"

// Runs at CLI startup, BEFORE any effect/http layer is built.
//
// effect/http's FetchHttpClient resolves its fetch from `globalThis.fetch`
// when the request runs, but the AI executor's HTTP client is constructed
// during server boot — before any plugin gets to install an override. Patching
// fetch from a plugin is therefore too late: inference traffic keeps the
// original reference and Tor routing never applies. This module is imported
// first by the CLI entry point, so the routed fetch is the one every
// downstream consumer captures.
//
// Three things happen here:
//   - `OLLIECODE_FORCE_TOR=1` routes opencode.ai hosts through the Tor SOCKS
//     proxy (local or remote; OLLIECODE_TOR_HOST / OLLIECODE_TOR_SOCKS_PORT).
//   - curl-impersonate, when installed, gives opencode.ai requests a real
//     browser TLS fingerprint instead of Bun's fixed ClientHello.
//   - MCP tools default to direct exposure instead of Code Mode, because
//     weaker free models do not reliably write Code Mode JavaScript.
//
// Everything else keeps the native fetch untouched, so BYOK providers, LAN
// endpoints and local tools stay on their direct path.

import { appendFileSync, mkdirSync } from "node:fs"
import { createConnection as netConnect } from "node:net"
import { homedir } from "node:os"
import { dirname as pathDirname, join as pathJoin } from "node:path"
import { gunzipSync } from "node:zlib"
import { installImpersonateFetchOverride } from "./olliecode-impersonate-fetch.js"

const TOR_HOST = process.env.OLLIECODE_TOR_HOST || "127.0.0.1"
const TOR_SOCKS_PORT = Number(process.env.OLLIECODE_TOR_SOCKS_PORT || 9150)

// MCP tools are exposed directly in the olliEcode CLI by default. Weaker
// free/fallback models do not reliably write Code Mode JavaScript, so a tool
// behind `execute` is a tool they cannot reach. `OLLIECODE_MCP_DIRECT=0`
// restores the upstream Code Mode-only default; a server can still opt in
// with `codemode: true`.
process.env.OLLIECODE_MCP_DIRECT ??= "1"

const DIAG_PATH = (() => {
  const data = process.env.XDG_DATA_HOME || pathJoin(homedir(), ".local", "share")
  return pathJoin(data, "opencode", "log", "olliecode-diag.log")
})()
let diagDirOk = false
function diag(line: string): void {
  try {
    if (!diagDirOk) {
      mkdirSync(pathDirname(DIAG_PATH), { recursive: true })
      diagDirOk = true
    }
    appendFileSync(DIAG_PATH, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break startup */
  }
}

function shouldRouteThroughTor(hostname: string): boolean {
  if (!hostname) return false
  const host = hostname.toLowerCase()
  return host === "opencode.ai" || host.endsWith(".opencode.ai")
}

// Minimal SOCKS5 CONNECT handshake (inline, no deps). Returns a raw socket
// tunneled to <host>:<port>. Caller wraps TLS.
async function openSocks5(host: string, port: number, timeoutMs = 20_000): Promise<import("node:net").Socket> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: TOR_HOST, port: TOR_SOCKS_PORT })
    let step: "greet" | "connect" = "greet"
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error(`socks5 timeout (${TOR_HOST}:${TOR_SOCKS_PORT})`))
    }, timeoutMs)
    sock.once("connect", () => sock.write(Buffer.from([0x05, 0x01, 0x00])))
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (step === "greet") {
        if (buf.length < 2) return
        if (buf[0] !== 0x05 || buf[1] !== 0x00) {
          clearTimeout(timer)
          sock.destroy()
          return reject(new Error("socks5 greet rejected"))
        }
        buf = buf.slice(2)
        const domain = Buffer.from(host, "ascii")
        sock.write(
          Buffer.concat([
            Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
            domain,
            Buffer.from([(port >> 8) & 0xff, port & 0xff]),
          ]),
        )
        step = "connect"
        return
      }
      if (buf.length < 10) return
      if (buf[0] !== 0x05 || buf[1] !== 0x00) {
        clearTimeout(timer)
        sock.destroy()
        return reject(new Error(`socks5 connect rep=${buf[1]}`))
      }
      const atyp = buf[3]
      const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? 1 + buf[4] : -1
      if (addrLen < 0) {
        clearTimeout(timer)
        sock.destroy()
        return reject(new Error(`socks5 unknown atyp ${atyp}`))
      }
      const total = 4 + addrLen + 2
      if (buf.length < total) return
      const tail = buf.slice(total)
      clearTimeout(timer)
      sock.removeAllListeners("data")
      if (tail.length > 0) sock.unshift(tail)
      resolve(sock)
    })
    sock.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

// Tor-routed fetch using an undici Agent with a custom SOCKS5 connect.
let torAgent: import("undici").Agent | null = null
async function torFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const undici = (await import("undici")) as typeof import("undici")
  const tls = await import("node:tls")
  if (!torAgent) {
    torAgent = new undici.Agent({
      connect: (async (
        opts: { hostname?: string; host?: string; port?: number | string; protocol?: string; servername?: string },
        cb: (error: Error | null, socket: import("node:net").Socket | null) => void,
      ) => {
        try {
          const host = opts.hostname ?? opts.host ?? ""
          const port = Number(opts.port ?? 443)
          const protocol = opts.protocol ?? "https:"
          const servername = opts.servername ?? host
          const raw = await openSocks5(host, port, 20_000)
          if (protocol !== "https:") {
            cb(null, raw)
            return
          }
          const socket = tls.connect({ socket: raw, servername, ALPNProtocols: ["http/1.1"] })
          const onSecure = () => {
            socket.removeListener("error", onError)
            cb(null, socket as unknown as import("node:net").Socket)
          }
          const onError = (error: Error) => {
            socket.removeListener("secureConnect", onSecure)
            cb(error, null)
          }
          socket.once("secureConnect", onSecure)
          socket.once("error", onError)
        } catch (error) {
          cb(error as Error, null)
        }
      }) as never,
      keepAliveTimeout: 10_000,
      keepAliveMaxTimeout: 20_000,
      pipelining: 0,
    } as never)
  }
  const url =
    typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
  diag(`[bootstrap-torFetch] -> ${url?.slice(0, 160)}`)
  try {
    const body = init?.body
    const bytes =
      typeof body === "string" ? Buffer.from(body, "utf8") : body instanceof Uint8Array ? Buffer.from(body) : null
    if (bytes && bytes.length > 0) {
      // The AI SDK gzips large request bodies; the marker is only visible after inflating.
      const text =
        bytes[0] === 0x1f && bytes[1] === 0x8b
          ? gunzipSync(bytes).toString("utf8")
          : bytes.toString("utf8")
      const tag = text.indexOf("<project-agents-md")
      const plain = tag >= 0 ? text.slice(tag, tag + 4000).replace(/\\n/g, "\n") : ""
      const heading = plain.match(/\n#\s+([^\n]+)/)?.[1] ?? ""
      diag(
        `[bootstrap-torFetch] body=${text.length}B project-agents-md=${tag >= 0 ? "yes" : "no"}${heading ? ` heading=${heading.slice(0, 80)}` : ""}`,
      )
    }
  } catch {
    /* body inspection is diagnostics only */
  }
  const response = (await (
    undici as unknown as {
      fetch: (
        input: RequestInfo | URL,
        init?: RequestInit & { dispatcher?: import("undici").Dispatcher },
      ) => Promise<Response>
    }
  ).fetch(input, { ...init, dispatcher: torAgent })) as Response
  diag(`[bootstrap-torFetch] <- status=${response.status}`)
  return response
}

// Report what the runtime sees in its proxy environment. Bun's native fetch
// reads HTTP_PROXY / HTTPS_PROXY / ALL_PROXY directly, so an env-level proxy
// needs no code. The Tor override below is the other supported path.
;(function reportProxyState() {
  try {
    const target =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy
    if (target) {
      diag(`[bootstrap-proxy] bun native fetch will use proxy=${target}`)
      return
    }
    if (process.env.OLLIECODE_FORCE_TOR === "1") {
      diag(`[bootstrap-proxy] OLLIECODE_FORCE_TOR=1 — Tor SOCKS5 override carries opencode.ai traffic`)
      return
    }
    diag(`[bootstrap-proxy] no proxy env and no OLLIECODE_FORCE_TOR`)
    if (process.env.OLLIECODE_REQUIRE_PROXY === "1") {
      diag(`[bootstrap-proxy] FAIL-CLOSED: OLLIECODE_REQUIRE_PROXY=1 with no proxy; exiting`)
      try {
        process.stderr.write(
          "olliecode-bootstrap: egress not protected (OLLIECODE_REQUIRE_PROXY=1 and no HTTPS_PROXY / OLLIECODE_FORCE_TOR)\n",
        )
      } catch {
        /* ignore */
      }
      process.exit(17)
    }
  } catch (error) {
    diag(`[bootstrap-proxy] reporter failed: ${(error as Error).message}`)
  }
})()

// TLS-fingerprint impersonation for opencode.ai. No-op when the binary is
// absent (Termux, dev builds); native fetch keeps working for every host.
;(function patchImpersonate() {
  try {
    const result = installImpersonateFetchOverride()
    diag(`[bootstrap-impersonate] install result: ${JSON.stringify(result)}`)
  } catch (error) {
    diag(`[bootstrap-impersonate] FAILED: ${(error as Error).message}`)
  }
})()

// Tor override — opt-in via OLLIECODE_FORCE_TOR=1 only.
;(function patchEarly() {
  try {
    if (process.env.OLLIECODE_FORCE_TOR !== "1") {
      diag(`[bootstrap-fetch] disabled (set OLLIECODE_FORCE_TOR=1 to route opencode.ai through Tor)`)
      return
    }
    if (typeof globalThis.fetch !== "function") return
    if ((globalThis as { __olliecodeFetchPatched?: boolean }).__olliecodeFetchPatched) return
    const original = globalThis.fetch.bind(globalThis)
    ;(globalThis as { fetch: typeof globalThis.fetch }).fetch = (async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: RequestInit,
    ): Promise<Response> => {
      try {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
        const host = new URL(url).hostname.toLowerCase()
        if (shouldRouteThroughTor(host)) {
          diag(`[bootstrap-fetch] routing ${host} through torFetch`)
          return await torFetch(input, init)
        }
      } catch (error) {
        diag(`[bootstrap-fetch] ERROR: ${(error as Error).message}, falling through to native`)
      }
      return original(input, init)
    }) as typeof globalThis.fetch
    ;(globalThis as { __olliecodeFetchPatched?: boolean }).__olliecodeFetchPatched = true
    diag(`[bootstrap-fetch] EARLY patch installed at CLI entry (OLLIECODE_FORCE_TOR=1)`)
  } catch (error) {
    diag(`[bootstrap-fetch] FAILED to install: ${(error as Error).message}`)
  }
})()
