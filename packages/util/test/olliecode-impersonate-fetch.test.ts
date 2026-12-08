import { afterEach, describe, expect, test } from "bun:test"
import { createServer, connect as netConnect, type Server, type Socket } from "node:net"
import type { AddressInfo } from "node:net"
import { createServer as createTlsServer, type TLSSocket } from "node:tls"
import {
  buildRequest,
  detectEgress,
  headerValue,
  parseHead,
  parseRetryAfter,
  request,
  TorEgress,
  ProxyEgress,
  type Egress,
  type Http1Response,
} from "../src/olliecode-transport.js"
import { wireRequest, fallbackBody, requestHasImage, decodeForRewrite } from "../src/olliecode-impersonate-fetch.js"
import { gzipSync, deflateSync } from "node:zlib"

const bytes = (input: string) => Buffer.from(input, "utf8")

// ---------------------------------------------------------------------------
// Local servers

const live: { server: Server; sockets: Set<Socket> }[] = []

function serve(handler: (socket: Socket) => void): Server {
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    handler(socket)
  })
  live.push({ server, sockets })
  return server
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port))
  })
}

afterEach(async () => {
  for (const entry of live.splice(0)) {
    for (const socket of entry.sockets) socket.destroy()
    await new Promise<void>((resolve) => entry.server.close(() => resolve()))
  }
})

class TestEgress implements Egress {
  readonly label = "test"
  dials = 0
  rotations = 0
  private readonly port: number
  constructor(port: number) {
    this.port = port
  }
  dial(): Promise<Socket> {
    this.dials += 1
    return new Promise((resolve, reject) => {
      const socket = netConnect({ host: "127.0.0.1", port: this.port })
      socket.once("connect", () => resolve(socket))
      socket.once("error", reject)
    })
  }
  async rotate() {
    this.rotations += 1
    return { ok: true, detail: "test rotation" }
  }
}

async function text(response: Http1Response): Promise<string> {
  if (!response.body) return ""
  return await new Response(response.body).text()
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Request serialisation and head parsing

describe("HTTP/1.1 request", () => {
  test("writes one connection with identity encoding and a fresh Host", () => {
    const { head } = buildRequest(
      new URL("https://opencode.ai/zen/v1/chat?x=1"),
      "post",
      [
        ["Host", "evil.example"],
        ["Accept-Encoding", "gzip, br"],
        ["X-Test", "a"],
      ],
      bytes("hi"),
    )
    const text = head.toString("utf8")
    expect(text.startsWith("POST /zen/v1/chat?x=1 HTTP/1.1\r\nHost: opencode.ai\r\n")).toBe(true)
    expect(text).toContain("X-Test: a")
    expect(text).toContain("Accept-Encoding: identity")
    expect(text).toContain("Content-Length: 2")
    expect(text).toContain("Connection: close")
    expect(text).not.toContain("evil.example")
    expect(text).not.toContain("gzip, br")
  })

  test("rejects header injection", () => {
    expect(() =>
      buildRequest(new URL("https://opencode.ai/"), "GET", [["X-Test", "a\r\nInjected: 1"]], null),
    ).toThrow()
  })
})

describe("response head", () => {
  test("parses CRLF and keeps duplicate headers in order", () => {
    const head = parseHead(
      bytes("HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nRetry-After: 12\r\nX-A: 1\r\nX-A: 2\r\n\r\n"),
    )
    expect(head.status).toBe(429)
    expect(head.statusText).toBe("Too Many Requests")
    expect(headerValue(head.headers, "retry-after")).toBe("12")
    expect(head.headers.filter(([name]) => name === "X-A").map(([, value]) => value)).toEqual(["1", "2"])
  })

  test("parses LF-only heads", () => {
    const head = parseHead(bytes("HTTP/1.1 200 OK\nContent-Type: text/event-stream\n\n"))
    expect(head.status).toBe(200)
    expect(headerValue(head.headers, "content-type")).toBe("text/event-stream")
  })

  test("rejects a block without a status line", () => {
    expect(() => parseHead(bytes("Content-Type: text/plain\r\n\r\n"))).toThrow()
  })
})

describe("Retry-After", () => {
  test("reads delta seconds", () => {
    expect(parseRetryAfter([["Retry-After", "2"]], 0)).toBe(2000)
  })

  test("reads an HTTP date", () => {
    const now = Date.parse("2026-01-01T00:00:00Z")
    expect(parseRetryAfter([["retry-after", "Thu, 01 Jan 2026 00:00:03 GMT"]], now)).toBe(3000)
  })

  test("returns null when absent or malformed", () => {
    expect(parseRetryAfter([], 0)).toBeNull()
    expect(parseRetryAfter([["Retry-After", "soon"]], 0)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Transport against a raw socket

describe("transport framing", () => {
  test("content-length body, one connection, socket closed after read", async () => {
    let closed = false
    const server = serve((socket) => {
      socket.on("close", () => (closed = true))
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello")
      })
    })
    const port = await listen(server)
    const egress = new TestEgress(port)
    const response = await request({
      url: `http://127.0.0.1:${port}/x`,
      method: "GET",
      headers: [],
      egress,
      headersTimeoutMs: 2_000,
    })
    expect(response.status).toBe(200)
    expect(response.bodyFraming).toBe("length")
    expect(headerValue(response.headers, "content-length")).toBeUndefined()
    expect(await text(response)).toBe("hello")
    await delay(50)
    expect(closed).toBe(true)
    expect(egress.dials).toBe(1)
  })

  test("chunked body streams before the response completes", async () => {
    let releaseSecond: (() => void) | undefined
    const second = new Promise<void>((resolve) => (releaseSecond = resolve))
    const server = serve((socket) => {
      socket.once("data", async () => {
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
        socket.write("9\r\ndata: 1\n\n\r\n")
        await second
        socket.write("9\r\ndata: 2\n\n\r\n0\r\n\r\n")
      })
    })
    const port = await listen(server)
    const response = await request({
      url: `http://127.0.0.1:${port}/stream`,
      method: "GET",
      headers: [],
      egress: new TestEgress(port),
      headersTimeoutMs: 2_000,
    })
    expect(response.bodyFraming).toBe("chunked")
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(Buffer.from(first.value!).toString()).toBe("data: 1\n\n")
    releaseSecond!()
    let body = ""
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      body += Buffer.from(next.value!).toString()
    }
    expect(body).toBe("data: 2\n\n")
  })

  test("close framing reads until EOF", async () => {
    const server = serve((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 200 OK\r\n\r\nbody-until-close")
      })
    })
    const port = await listen(server)
    const response = await request({
      url: `http://127.0.0.1:${port}/close`,
      method: "GET",
      headers: [],
      egress: new TestEgress(port),
      headersTimeoutMs: 2_000,
    })
    expect(response.bodyFraming).toBe("close")
    expect(await text(response)).toBe("body-until-close")
  })

  test("cancelling the body destroys the connection", async () => {
    let closed: (() => void) | undefined
    const closedPromise = new Promise<void>((resolve) => (closed = resolve))
    const server = serve((socket) => {
      socket.on("close", () => closed!())
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
        socket.write("4\r\nping\r\n")
      })
    })
    const port = await listen(server)
    const response = await request({
      url: `http://127.0.0.1:${port}/cancel`,
      method: "GET",
      headers: [],
      egress: new TestEgress(port),
      headersTimeoutMs: 2_000,
    })
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()
    await closedPromise
  })

  test("headers deadline rejects a silent server", async () => {
    const server = serve((socket) => {
      socket.on("data", () => {
        /* read the request, never answer */
      })
    })
    const port = await listen(server)
    const started = Date.now()
    await expect(
      request({
        url: `http://127.0.0.1:${port}/silent`,
        method: "GET",
        headers: [],
        egress: new TestEgress(port),
        headersTimeoutMs: 150,
      }),
    ).rejects.toMatchObject({ code: "headers-timeout" })
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

// ---------------------------------------------------------------------------
// TLS

const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBjzCCATagAwIBAgIUTpIpzH94a4HI/bweP+lWbjuKorwwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMCAXDTI2MTIwODEyMjUyMFoYDzIxMjYxMTE0
MTIyNTIwWjAUMRIwEAYDVQQDDAkxMjcuMC4wLjEwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAAQFL880310QytoCHZef8aaZtIQbUmthDExf/EagTv0XF13hc6IDEeMQ
0Vs0mCcDNVHwi5pdRIA2ska13tyRhk1Zo2QwYjAdBgNVHQ4EFgQUM6QusLadTijG
zVGdPu5uvBt+rlgwHwYDVR0jBBgwFoAUM6QusLadTijGzVGdPu5uvBt+rlgwDwYD
VR0TAQH/BAUwAwEB/zAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0cAMEQC
IG+KPPa844FrjwqJffezUTwy5ac/j64mY1GQ7YokFAz/AiBaPhZn0fQKa4UCxeuy
gd05K7f6aNLHsaep1Jc40ay6gA==
-----END CERTIFICATE-----`

const TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgLg3YeSfR5F5j8WXa
egVL2Keev7CnmnaBT62IPsPZ1+mhRANCAAQFL880310QytoCHZef8aaZtIQbUmth
DExf/EagTv0XF13hc6IDEeMQ0Vs0mCcDNVHwi5pdRIA2ska13tyRhk1Z
-----END PRIVATE KEY-----`

function serveTls(handler: (socket: TLSSocket) => void): Server {
  const sockets = new Set<Socket>()
  const server = createTlsServer({ cert: TLS_CERT, key: TLS_KEY }, (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    handler(socket)
  })
  live.push({ server, sockets })
  return server
}

describe("TLS transport", () => {
  test("verifies a certificate against the supplied CA and reads the body", async () => {
    const server = serveTls((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\ntls"))
    })
    const port = await listen(server)
    const response = await request({
      url: `https://127.0.0.1:${port}/secure`,
      method: "GET",
      headers: [],
      egress: new TestEgress(port),
      headersTimeoutMs: 3_000,
      tls: { ca: TLS_CERT },
    })
    expect(response.status).toBe(200)
    expect(await text(response)).toBe("tls")
  })

  test("rejects an untrusted certificate by default", async () => {
    const server = serveTls((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"))
    })
    const port = await listen(server)
    await expect(
      request({
        url: `https://127.0.0.1:${port}/secure`,
        method: "GET",
        headers: [],
        egress: new TestEgress(port),
        headersTimeoutMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: "tls" })
  })
})

// ---------------------------------------------------------------------------
// Compressed request bodies

describe("decodeForRewrite", () => {
  const json = JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] })

  test("passes an identity body through untouched", () => {
    const body = bytes(json)
    expect(decodeForRewrite(body, [["content-encoding", "identity"]])).toEqual(body)
    expect(decodeForRewrite(body, [])).toEqual(body)
  })

  test("gunzips a gzipped chat body", () => {
    const encoded = gzipSync(bytes(json))
    const decoded = decodeForRewrite(encoded, [["content-encoding", "gzip"]])
    expect(decoded?.toString("utf8")).toBe(json)
  })

  test("inflates a deflate body", () => {
    const encoded = deflateSync(bytes(json))
    const decoded = decodeForRewrite(encoded, [["content-encoding", "deflate"]])
    expect(decoded?.toString("utf8")).toBe(json)
  })

  test("returns null for a body that does not match its encoding", () => {
    expect(decodeForRewrite(bytes(json), [["content-encoding", "gzip"]])).toBeNull()
    expect(decodeForRewrite(bytes(json), [["content-encoding", "br"]])).toBeNull()
    expect(decodeForRewrite(bytes(json), [["content-encoding", "zstd"]])).toBeNull()
  })

  test("keeps the body when it is empty", () => {
    expect(decodeForRewrite(Buffer.alloc(0), [["content-encoding", "gzip"]])).toEqual(Buffer.alloc(0))
    expect(decodeForRewrite(null, [["content-encoding", "gzip"]])).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 429 retry

describe("429 retry", () => {
  test("rotates the egress and retries on a new connection", async () => {
    const body429 = JSON.stringify({ type: "error", error: { type: "FreeUsageLimitError" } })
    let hits = 0
    const server = serve((socket) => {
      let buffered = Buffer.alloc(0)
      socket.on("data", (chunk) => {
        buffered = Buffer.concat([buffered, chunk])
        if (!buffered.includes("\r\n\r\n")) return
        hits += 1
        if (hits === 1) {
          socket.end(
            `HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\n` +
              `Retry-After: 0\r\nContent-Length: ${Buffer.byteLength(body429)}\r\n\r\n${body429}`,
          )
          return
        }
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
      })
    })
    const port = await listen(server)
    const egress = new TestEgress(port)
    const result = await wireRequest(
      `http://127.0.0.1:${port}/chat/completions`,
      "POST",
      [["content-type", "application/json"]],
      bytes("{}"),
      { egress, attempts: 2, retry: true, log: () => {} },
    )
    expect(result.response.status).toBe(200)
    expect(result.attempts).toBe(2)
    expect(egress.dials).toBe(2)
    expect(egress.rotations).toBe(1)
    expect(await text(result.response)).toBe("ok")
  })
})

// ---------------------------------------------------------------------------
// Proxy dialects

describe("egress dialects", () => {
  test("SOCKS5 Tor dial uses a fresh isolation credential per attempt", async () => {
    const usernames: string[] = []
    let connections = 0
    const server = serve((socket) => {
      connections += 1
      let buffered = Buffer.alloc(0)
      let stage: "greet" | "auth" | "connect" = "greet"
      socket.on("data", (chunk) => {
        buffered = Buffer.concat([buffered, chunk])
        for (;;) {
          if (stage === "greet") {
            if (buffered.length < 2) return
            const count = buffered[1]
            if (buffered.length < 2 + count) return
            const methods = buffered.subarray(2, 2 + count)
            buffered = buffered.subarray(2 + count)
            if (!methods.includes(2)) {
              socket.end(Buffer.from([5, 0xff]))
              return
            }
            socket.write(Buffer.from([5, 2]))
            stage = "auth"
            continue
          }
          if (stage === "auth") {
            if (buffered.length < 2) return
            const userLength = buffered[1]
            if (buffered.length < 2 + userLength + 1) return
            const passLength = buffered[2 + userLength]
            if (buffered.length < 2 + userLength + 1 + passLength) return
            usernames.push(buffered.subarray(2, 2 + userLength).toString("utf8"))
            buffered = buffered.subarray(2 + userLength + 1 + passLength)
            socket.write(Buffer.from([1, 0]))
            stage = "connect"
            continue
          }
          if (buffered.length < 5) return
          const atyp = buffered[3]
          const addressLength = atyp === 1 ? 4 : atyp === 4 ? 16 : atyp === 3 ? 1 + buffered[4] : -1
          if (addressLength < 0) {
            socket.destroy()
            return
          }
          if (buffered.length < 4 + addressLength + 2) return
          buffered = buffered.subarray(4 + addressLength + 2)
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
          return
        }
      })
    })
    const port = await listen(server)
    const tor = new TorEgress(new URL(`socks5h://127.0.0.1:${port}`), { host: "127.0.0.1", port: 1 })
    const first = await tor.dial({ host: "opencode.ai", port: 443, tls: true }, new AbortController().signal)
    first.destroy()
    const second = await tor.dial({ host: "opencode.ai", port: 443, tls: true }, new AbortController().signal)
    second.destroy()
    expect(connections).toBe(2)
    expect(usernames).toHaveLength(2)
    expect(usernames[0]).not.toBe(usernames[1])
  })

  test("Tor rotate reports OK when the control port acknowledges NEWNYM", async () => {
    const server = serve((socket) => {
      socket.once("data", () => {
        socket.end("250 OK\r\n250 OK\r\n250 closing connection\r\n")
      })
    })
    const port = await listen(server)
    const tor = new TorEgress(new URL("socks5h://127.0.0.1:9150"), { host: "127.0.0.1", port, password: "test" })
    const result = await tor.rotate()
    expect(result.ok).toBe(true)
  })

  test("HTTP CONNECT dial sends the authority and accepts 200", async () => {
    let head = ""
    const server = serve((socket) => {
      let buffered = Buffer.alloc(0)
      socket.on("data", (chunk) => {
        buffered = Buffer.concat([buffered, chunk])
        const end = buffered.indexOf("\r\n\r\n")
        if (end < 0) return
        head = buffered.subarray(0, end).toString("utf8")
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
      })
    })
    const port = await listen(server)
    const proxy = new ProxyEgress("http", new URL(`http://127.0.0.1:${port}`))
    const socket = await proxy.dial({ host: "opencode.ai", port: 443, tls: true }, new AbortController().signal)
    socket.destroy()
    expect(head.startsWith("CONNECT opencode.ai:443 HTTP/1.1\r\n")).toBe(true)
  })

  test("SOCKS4a dial sends the hostname after the user id", async () => {
    let host = ""
    const server = serve((socket) => {
      let buffered = Buffer.alloc(0)
      socket.on("data", (chunk) => {
        buffered = Buffer.concat([buffered, chunk])
        if (buffered.length < 9) return
        const userEnd = buffered.indexOf(0, 8)
        if (userEnd < 0) return
        const hostEnd = buffered.indexOf(0, userEnd + 1)
        if (hostEnd < 0) return
        host = buffered.subarray(userEnd + 1, hostEnd).toString("utf8")
        socket.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]))
      })
    })
    const port = await listen(server)
    const proxy = new ProxyEgress("socks4a", new URL(`socks4a://127.0.0.1:${port}`))
    const socket = await proxy.dial({ host: "opencode.ai", port: 443, tls: true }, new AbortController().signal)
    socket.destroy()
    expect(host).toBe("opencode.ai")
  })
})

describe("egress selection", () => {
  test("explicit direct wins over a proxy", () => {
    const egress = detectEgress({ env: { OLLIECODE_EGRESS: "direct", HTTPS_PROXY: "socks5://127.0.0.1:9050" } })
    expect(egress.label).toBe("direct")
  })

  test("FORCE_TOR builds a Tor route", () => {
    const egress = detectEgress({ env: { OLLIECODE_FORCE_TOR: "1", OLLIECODE_TOR_SOCKS_PORT: "9150" } })
    expect(egress.label.startsWith("tor ")).toBe(true)
  })

  test("proxy env builds the matching dialect", () => {
    const egress = detectEgress({ env: { OLLIECODE_PROXY: "socks5h://127.0.0.1:9050" } })
    expect(egress.label.startsWith("socks5 ")).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Existing fallback helpers

describe("vision routing", () => {
  test("detects image_url, inline file images, and nested content", () => {
    const one = Buffer.from(
      JSON.stringify({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
        ],
      }),
    )
    expect(requestHasImage(one)).toBe(true)
    const two = Buffer.from(
      JSON.stringify({
        messages: [{ role: "user", content: [{ type: "file", file: { mime_type: "image/jpeg", file_data: "AA" } }] }],
      }),
    )
    expect(requestHasImage(two)).toBe(true)
    const three = Buffer.from(
      JSON.stringify({
        messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type: "image", source: {} }] }] }],
      }),
    )
    expect(requestHasImage(three)).toBe(true)
  })

  test("leaves text-only and malformed bodies alone", () => {
    const text = Buffer.from(
      JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "image_url is a field" }] }] }),
    )
    expect(requestHasImage(text)).toBe(false)
    expect(requestHasImage(null)).toBe(false)
    expect(requestHasImage(Buffer.from("{not json"))).toBe(false)
  })
})

describe("free-limit fallback body", () => {
  test("replaces image parts with text for text-only fallback providers", async () => {
    const body = Buffer.from(
      JSON.stringify({
        stream: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what is in this image?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
          {
            role: "user",
            content: [{ type: "file", file: { mime_type: "image/jpeg", file_data: "AAAA" } }],
          },
        ],
      }),
      "utf8",
    )

    const parsed = JSON.parse((await fallbackBody(body)) ?? "{}") as {
      messages: Array<{ content: Array<{ type: string; text?: string }> }>
    }

    expect(parsed.messages[0].content).toEqual([
      { type: "text", text: "what is in this image?" },
      { type: "text", text: "[image omitted: the fallback model does not accept images and OCR found no text]" },
    ])
    expect(parsed.messages[1].content).toEqual([
      { type: "text", text: "[image omitted: the fallback model does not accept images and OCR found no text]" },
    ])
  })

  test("keeps images when the fallback model supports vision", async () => {
    const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
    const body = Buffer.from(
      JSON.stringify({
        messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, image] }],
      }),
      "utf8",
    )
    const parsed = JSON.parse((await fallbackBody(body, "deepseek-chat", true)) ?? "{}") as {
      messages: Array<{ content: unknown[] }>
    }
    expect(parsed.messages[0].content).toEqual([{ type: "text", text: "what is this?" }, image])
  })

  test("compacts the Pollinations fallback body", async () => {
    const big = "x".repeat(20000)
    const body = Buffer.from(
      JSON.stringify({
        messages: [
          { role: "system", content: big },
          ...Array.from({ length: 8 }, (_, index) => ({ role: "user", content: `${index} ${big}` })),
          { role: "user", content: "last" },
        ],
        tools: [
          { type: "function", function: { name: "read" } },
          { type: "function", function: { name: "webfetch" } },
        ],
        max_tokens: 8000,
      }),
    )

    const parsed = JSON.parse((await fallbackBody(body, "openai", false, true)) ?? "{}") as {
      messages: Array<{ role: string; content: string }>
      tools: unknown[]
      max_tokens: number
    }

    expect(parsed.messages.length).toBeLessThanOrEqual(8)
    expect(parsed.messages[1].content.length).toBeLessThan(5000)
    expect(parsed.tools).toEqual([{ type: "function", function: { name: "read" } }])
    expect(parsed.max_tokens).toBe(2048)
    expect(parsed.messages.at(-1)?.content).toBe("last")
  })

  test("keeps ordinary text and tool messages unchanged", async () => {
    const body = Buffer.from(
      JSON.stringify({
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hello" },
          { role: "tool", tool_call_id: "call_1", content: '{"ok":true}' },
        ],
      }),
      "utf8",
    )

    const parsed = JSON.parse((await fallbackBody(body)) ?? "{}") as { messages: unknown[] }
    expect(parsed.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hello" },
      { role: "tool", tool_call_id: "call_1", content: '{"ok":true}' },
    ])
  })
})
