export * as OlliecodeImpersonateFetch from "./olliecode-impersonate-fetch.js"

// olliEcode HTTP transport override for opencode.ai.
//
// Every opencode.ai request is served by `olliecode-transport.ts`: dial
// (direct / HTTP CONNECT / SOCKS4a / SOCKS5 / SOCKS5 over Tor), a BoringSSL
// handshake shaped like Bun's, a raw HTTP/1.1 request, a bounded header read,
// then an unbounded streaming body. One request = one connection. No pool, no
// keep-alive reuse, no HTTP/2 — deliberate, because each Tor attempt must land
// on a fresh circuit and a stale tunnel is worse than a new handshake.
//
// 429 handling is part of the transport contract: a 429 closes that response,
// rotates the egress (SIGNAL NEWNYM for Tor, fresh isolation credentials for
// every dial), honours a bounded Retry-After, and retries on a brand-new TLS
// connection. Only after those attempts are exhausted does the provider
// fallback (DeepSeek key → relay → Pollinations) take over.
//
// The fingerprint is Bun's BoringSSL profile rather than curl-impersonate:
// node:tls in Bun uses the same TLS stack, and the cipher list is pinned to
// Bun's order. The two extensions node:tls cannot emit (status_request and
// signed_certificate_timestamp) are the only observable delta; see
// OLLIECODE.md.

import { execFile } from "node:child_process"
import { appendFileSync, mkdirSync } from "node:fs"
import { writeFile, unlink } from "node:fs/promises"
import { createHash } from "node:crypto"
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib"
import { homedir, hostname, tmpdir } from "node:os"
import { dirname as pathDirname, join as pathJoin } from "node:path"
import {
  DirectEgress,
  detectEgress,
  parseRetryAfter,
  request as transportRequest,
  responseFromTransport,
  sleep,
  type Egress,
  type Http1Response,
} from "./olliecode-transport.js"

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
  } catch { /* ignore */ }
}

// opencode.ai hosts are the only ones the transport owns. Everything else
// (BYOK providers, local tools, updates) keeps the runtime's native fetch.
function isOpencodeHost(hostname: string | undefined): boolean {
  if (!hostname) return false
  const h = hostname.toLowerCase()
  return h === "opencode.ai" || h.endsWith(".opencode.ai")
}

// Convert a Headers / plain-object / entries-iterable into a flat
// [key, value] list. We avoid Headers#entries() iteration semantics bugs by
// doing the normalisation ourselves — some runtimes drop duplicate keys.
function toHeaderPairs(h: HeadersInit | undefined): [string, string][] {
  if (!h) return []
  if (h instanceof Headers) {
    const out: [string, string][] = []
    h.forEach((v, k) => out.push([k, v]))
    return out
  }
  if (Array.isArray(h)) return h.map(([k, v]) => [String(k), String(v)])
  return Object.entries(h as Record<string, string>).map(([k, v]) => [k, String(v)])
}

// Read a body (ReadableStream | Buffer | string | undefined) into a Buffer
// the transport can replay on a retry attempt. Streams are fully consumed.
async function bodyToBuffer(body: BodyInit | null | undefined): Promise<Buffer | null> {
  if (body == null) return null
  if (typeof body === "string") return Buffer.from(body, "utf8")
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (body instanceof Buffer) return body
  // Blob / FormData / URLSearchParams / ReadableStream — route through the
  // Response constructor to get a uniform arrayBuffer().
  try {
    const ab = await new Response(body as BodyInit).arrayBuffer()
    return Buffer.from(ab)
  } catch (e) {
    diag(`[transport] body coercion failed: ${(e as Error).message}`)
    return null
  }
}

// ---------------------------------------------------------------------------
// Transport wiring

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

const HEADERS_TIMEOUT_MS = clampInt(process.env.OLLIECODE_HEADERS_TIMEOUT_MS, 30_000, 1_000, 300_000)
const RETRY_ATTEMPTS = clampInt(process.env.OLLIECODE_429_ATTEMPTS, 3, 1, 10)
const RETRY_AFTER_CAP_MS = clampInt(process.env.OLLIECODE_429_MAX_WAIT_MS, 8_000, 0, 120_000)

let _egress: Egress | undefined
function egress(): Egress {
  if (!_egress) _egress = detectEgress({ log: diag })
  return _egress
}

// Provider fallbacks talk to third-party APIs with their own credentials.
// They stay direct: Tor exits are frequently challenged by OpenAI/DeepSeek
// front doors, and the fingerprint work is about opencode.ai.
let _direct: Egress | undefined
function directEgress(): Egress {
  if (!_direct) _direct = new DirectEgress()
  return _direct
}

function retryEnabled(): boolean {
  const raw = process.env.OLLIECODE_429_RETRY
  return raw !== "0" && raw !== "false"
}

function retryDelay(retryAfter: number | null): number {
  const jitter = Math.floor(Math.random() * 251)
  if (retryAfter !== null && retryAfter <= RETRY_AFTER_CAP_MS) return retryAfter + jitter
  // A bucket that advertises 30+ minutes is not going to unblock inside a
  // request. Rotate immediately and let the next attempt prove it; waiting
  // the advertised time is exactly what the old cooldown did.
  return 150 + jitter
}

export async function wireRequest(
  url: string,
  method: string,
  headers: [string, string][],
  body: Buffer | null,
  options: {
    egress: Egress
    signal?: AbortSignal
    attempts?: number
    retry?: boolean
    headersTimeoutMs?: number
    log?: (line: string) => void
  },
): Promise<{ response: Http1Response; attempts: number }> {
  const log = options.log ?? diag
  const attempts = options.attempts ?? RETRY_ATTEMPTS
  const retry = options.retry ?? retryEnabled()
  let attempt = 0
  for (;;) {
    attempt += 1
    const response = await transportRequest({
      url,
      method,
      headers,
      body,
      signal: options.signal,
      egress: options.egress,
      headersTimeoutMs: options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS,
      log,
    })
    if (response.status !== 429 || !retry || attempt >= attempts) return { response, attempts: attempt }

    const retryAfter = parseRetryAfter(response.headers)
    log(
      `[transport] 429 attempt=${attempt}/${attempts} route=${options.egress.label} ` +
        `retry-after=${retryAfter === null ? "none" : `${Math.round(retryAfter / 1000)}s`}`,
    )
    try {
      await response.body?.cancel()
    } catch {
      /* the connection is discarded anyway */
    }
    const rotation = await options.egress.rotate?.()
    if (rotation) log(`[transport] rotate ${rotation.ok ? "ok" : "failed"}: ${rotation.detail}`)
    const delay = retryDelay(retryAfter)
    log(`[transport] retry in ${delay}ms on a fresh connection`)
    await sleep(delay, options.signal)
  }
}

async function readText(response: Http1Response, limit = 64 * 1024): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      if (!next.value) continue
      chunks.push(Buffer.from(next.value))
      total += next.value.length
      if (total >= limit) break
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* already closed */
    }
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8")
}

const OCR_SCRIPT = `
param([string]$Path)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($op, $type) { $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $task.Wait(); $task.Result }
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) { exit 3 }
$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$result.Text
`

const ocrCache = new Map<string, string>()
let ocrScriptPath: Promise<string> | undefined

function ensureOcrScript() {
  ocrScriptPath ??= (async () => {
    const file = pathJoin(tmpdir(), "olliecode-win-ocr.ps1")
    await writeFile(file, OCR_SCRIPT, "utf8")
    return file
  })()
  return ocrScriptPath
}

function runOcr(script: string, image: string) {
  return new Promise<string>((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Path", image],
      { timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    )
  })
}

async function ocrImage(data: Buffer) {
  if (process.platform !== "win32" || data.length === 0) return undefined
  const hash = createHash("sha256").update(data).digest("hex")
  const cached = ocrCache.get(hash)
  if (cached !== undefined) return cached || undefined
  const image = pathJoin(tmpdir(), `olliecode-ocr-${process.pid}-${hash.slice(0, 12)}.png`)
  try {
    const script = await ensureOcrScript()
    await writeFile(image, data)
    const text = (await runOcr(script, image)).trim()
    ocrCache.set(hash, text)
    return text || undefined
  } catch (error) {
    diag(`[fallback] OCR failed: ${(error as Error).message}`)
    ocrCache.set(hash, "")
    return undefined
  } finally {
    await unlink(image).catch(() => undefined)
  }
}

function imageBytes(part: Record<string, unknown>) {
  const url = (part.image_url as { url?: unknown } | undefined)?.url
  if (typeof url === "string" && url.startsWith("data:")) {
    const comma = url.indexOf(",")
    if (comma >= 0 && /;base64/i.test(url.slice(5, comma))) return Buffer.from(url.slice(comma + 1), "base64")
  }
  const file = part.file as { file_data?: unknown; mime_type?: unknown } | undefined
  if (typeof file?.file_data === "string") return Buffer.from(file.file_data, "base64")
  return undefined
}

async function fallbackMessages(messages: unknown[], allowImages: boolean) {
  return Promise.all(
    messages.map(async (message) => {
      if (!message || typeof message !== "object" || !("content" in message)) return message
      const content = (message as { content?: unknown }).content
      if (!Array.isArray(content)) return message
      const parts = await Promise.all(
        content.map(async (part) => {
          if (!part || typeof part !== "object") return [part]
          const value = part as Record<string, unknown>
          const type = value.type
          const file = value.file as { mime_type?: unknown } | undefined
          const mime =
            typeof file?.mime_type === "string"
              ? file.mime_type
              : typeof value.mime === "string"
                ? value.mime
                : undefined
          const image =
            type === "image_url" ||
            type === "image" ||
            type === "input_image" ||
            (typeof mime === "string" && mime.startsWith("image/"))
          const media =
            image ||
            type === "file" ||
            type === "media" ||
            type === "input_file" ||
            (typeof mime === "string" && mime !== "text/plain")
          if (!media) return [part]
          // DeepSeek V4.1 Flash accepts image_url despite older docs saying
          // text-only, so keep the image when the fallback supports vision.
          if (image && allowImages) return [part]
          if (!image) {
            return [
              {
                type: "text",
                text: `[attachment omitted: ${mime ?? String(type)}; the fallback model is text-only]`,
              },
            ]
          }
          // A text-only fallback cannot see the bytes. OCR turns the common
          // case (a Snipping Tool capture, a screenshot of an error) into text
          // instead of silently dropping the image.
          const bytes = imageBytes(value)
          const text = bytes === undefined ? undefined : await ocrImage(bytes)
          diag(
            `[fallback] media part type=${String(type)} mime=${mime ?? "n/a"} bytes=${bytes?.length ?? 0} ocr=${text?.length ?? 0}`,
          )
          return [
            {
              type: "text",
              text: text
                ? `[image text]\n${text}`
                : "[image omitted: the fallback model does not accept images and OCR found no text]",
            },
          ]
        }),
      )
      return { ...message, content: parts.flat() }
    }),
  )
}

// The anonymous opencode.ai free pool is a single global bucket: the same
// 429 + Retry-After comes back from every IP, every session/project/client
// header, every TLS profile, the OpenAI/Anthropic/Responses/SystemOne paths,
// and the dev host. Rotating any of those cannot reset it. The only way to
// keep the agent running is to switch the *provider* for the request.
const FALLBACK_TOOLS = new Set(["read", "write", "edit", "glob", "grep", "shell", "list", "patch", "todowrite", "todoread"])

const truncateText = (text: string, max = 4000) => (text.length > max ? `${text.slice(0, max)}\n[truncated]` : text)

const textOf = (content: unknown) => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join("\n")
}

const compactMessage = (message: unknown, max = 4000) => {
  if (!message || typeof message !== "object") return message
  const value = message as Record<string, unknown>
  if (typeof value.content === "string") return { ...value, content: truncateText(value.content, max) }
  if (!Array.isArray(value.content)) return value
  return {
    ...value,
    content: value.content.map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? { ...part, text: truncateText(String((part as { text?: unknown }).text ?? ""), max) }
        : part,
    ),
  }
}

// Pollinations accepts a much smaller body than the agent normally sends.
// The full system prompt, tool schemas and history can reach 80k tokens, and
// the anonymous endpoint then sits on the request instead of answering. Keep
// a short directive, a clipped system prompt and the last few turns.
function compactFallbackMessages(messages: unknown[]) {
  const directive = {
    role: "system",
    content: "Fallback mode: keep answers concise. Use the available tools when needed. The context below is trimmed.",
  }
  const system = messages.filter((message) => (message as { role?: unknown } | null)?.role === "system")
  const rest = messages.filter((message) => (message as { role?: unknown } | null)?.role !== "system")
  const tail = rest.slice(-6).map((message) => compactMessage(message))
  if (!system.length) return [directive, ...tail]
  return [directive, { role: "system", content: truncateText(textOf((system[0] as { content?: unknown }).content)) }, ...tail]
}

function compactFallbackTools(tools: unknown) {
  if (!Array.isArray(tools)) return undefined
  const kept = tools.filter((tool) => {
    const name = (tool as { function?: { name?: unknown } } | null)?.function?.name
    return typeof name === "string" && FALLBACK_TOOLS.has(name)
  })
  return kept.length ? kept : undefined
}

// This rewrites an OpenAI Chat body into the tiny compatible subset that
// Pollinations' free OpenAI endpoint accepts. Tool calls and SSE survive.
export async function fallbackBody(
  body: Buffer | null,
  model = process.env.OLLIECODE_FREE_FALLBACK_MODEL || "openai",
  allowImages = false,
  compact = false,
): Promise<string | null> {
  if (!body) return null
  try {
    const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>
    if (!Array.isArray(parsed.messages)) {
      diag("[fallback] rewrite skipped: messages is not an array")
      return null
    }
    // Title and summary helpers share the same provider but are not the
    // user's reply. Pollinations serves one generation at a time, so letting
    // them take the slot delays the actual answer; leave them on opencode.ai
    // and let the normal title fallback name the session.
    const conversation = JSON.stringify(parsed.messages)
    if (
      conversation.includes("You name conversations") ||
      conversation.includes("Summarize what was done in this conversation")
    ) {
      diag("[fallback] rewrite skipped: title or summary request")
      return null
    }
    const messages = await fallbackMessages(parsed.messages, allowImages)
    const out: Record<string, unknown> = {
      model,
      messages: compact ? compactFallbackMessages(messages) : messages,
      stream: parsed.stream ?? true,
    }
    for (const key of ["tools", "tool_choice", "temperature", "top_p", "stop", "response_format"]) {
      if (parsed[key] !== undefined) out[key] = parsed[key]
    }
    const max = parsed.max_tokens ?? parsed.max_completion_tokens
    if (max !== undefined) out.max_tokens = max
    if (typeof out.max_tokens === "number" && out.max_tokens > 8192) out.max_tokens = 8192
    if (compact) {
      const tools = compactFallbackTools(parsed.tools)
      if (tools) out.tools = tools
      else {
        delete out.tools
        delete out.tool_choice
      }
      const limit = typeof out.max_tokens === "number" ? out.max_tokens : 2048
      out.max_tokens = Math.min(limit, 2048)
    }
    return JSON.stringify(out)
  } catch (e) {
    diag(`[fallback] rewrite failed: ${(e as Error).message}`)
    return null
  }
}

// Pollinations' anonymous classic endpoint serves one generation at a time
// per IP. The desktop issues the reply and the title request together, so
// without a local queue the second gets "Your previous request is still
// running" and the UI shows a retry error. Serialize fallback requests and
// hold the slot until the stream is consumed.
let fallbackTail: Promise<void> = Promise.resolve()

function fallbackEnabled() {
  return process.env.OLLIECODE_FREE_FALLBACK !== "0" && process.env.OLLIECODE_FREE_FALLBACK !== "false"
}

// The free-model path is rate limited by the fallback provider itself. Prefer
// the DeepSeek key the user already configured: it answers in ~1 s and does
// not have Pollinations' one-reply-per-45-seconds window. Pollinations stays
// the fallback when no key exists or when explicitly selected.
let deepseekKeyCache: string | undefined

async function deepseekKey() {
  if (deepseekKeyCache) return deepseekKeyCache
  const env = process.env.OLLIECODE_DEEPSEEK_KEY || process.env.DEEPSEEK_API_KEY
  if (env) return (deepseekKeyCache = env)
  const data = process.env.XDG_DATA_HOME || pathJoin(homedir(), ".local", "share")
  // local-channel builds keep credentials in opencode-local.db; older
  // installs and the upstream desktop use opencode.db. Try both so a fresh
  // install does not silently fall back to the 45-second Pollinations slot.
  for (const name of ["opencode-local.db", "opencode.db"]) {
    try {
      const { Database } = await import("bun:sqlite")
      const db = new Database(pathJoin(data, "opencode", name), { readonly: true })
      try {
        const row = db
          .query("select value from credential where integration_id = 'deepseek' and active = 1 limit 1")
          .get() as { value?: string } | undefined
        if (row?.value === undefined) continue
        const parsed = JSON.parse(row.value) as { type?: string; key?: string }
        if (parsed.type === "key" && parsed.key) return (deepseekKeyCache = parsed.key)
      } finally {
        db.close()
      }
    } catch {
      // Missing DB, old schema, or locked file: try the next path.
    }
  }
  // Do not cache absence: the user can connect a key after this process booted.
  return undefined
}

async function withFallbackSlot(run: (release: () => void) => Promise<Response>): Promise<Response> {
  const previous = fallbackTail
  let resolveSlot!: () => void
  fallbackTail = new Promise<void>((resolve) => (resolveSlot = resolve))
  let released = false
  const release = () => {
    if (released) return
    released = true
    resolveSlot()
  }
  await previous
  try {
    return await run(release)
  } catch (cause) {
    release()
    throw cause
  }
}

function holdFallbackSlot(response: Response, release: () => void): Response {
  if (!response.body) {
    release()
    return response
  }
  const reader = response.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          release()
          controller.close()
          return
        }
        controller.enqueue(next.value)
      } catch (cause) {
        release()
        controller.error(cause)
      }
    },
    cancel(reason) {
      release()
      return reader.cancel(reason)
    },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

function busyFallbackBody(text: string) {
  return /previous request is still running|Classic API answers 1 request/i.test(text)
}

export function requestHasImage(body: Buffer | null) {
  if (!body || body.length === 0) return false
  try {
    const parsed = JSON.parse(body.toString("utf8")) as { messages?: unknown }
    if (!Array.isArray(parsed.messages)) return false
    const scan = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return false
      if (Array.isArray(value)) return value.some(scan)
      const part = value as Record<string, unknown>
      if (part.type === "image_url" || part.type === "image" || part.type === "input_image") return true
      const file = part.file as { mime_type?: unknown } | undefined
      const mime =
        typeof part.mime_type === "string"
          ? part.mime_type
          : typeof part.mime === "string"
            ? part.mime
            : typeof file?.mime_type === "string"
              ? file.mime_type
              : undefined
      if (typeof mime === "string" && mime.startsWith("image/")) return true
      return "content" in part ? scan(part.content) : false
    }
    return parsed.messages.some(scan)
  } catch {
    return false
  }
}

// Run the provider fallback for a chat-completions body. Returns undefined
// when the request is not eligible (titles/summaries, fallback disabled, or no
// usable body); callers then keep the original response.
const installId = () => createHash("sha256").update(`${homedir()}|${hostname()}`).digest("hex").slice(0, 32)

async function directRequest(
  url: string,
  method: string,
  headers: [string, string][],
  body: Buffer | null,
  headersTimeoutMs = 45_000,
): Promise<Http1Response> {
  return transportRequest({
    url,
    method,
    headers,
    body,
    egress: directEgress(),
    headersTimeoutMs,
    log: diag,
  })
}

async function fallbackResponse(url: string, body: Buffer | null): Promise<Response | undefined> {
  if (!fallbackEnabled() || !/\/chat\/completions(?:\?|$)/.test(url)) return
  const provider = (process.env.OLLIECODE_FREE_FALLBACK_PROVIDER || "auto").toLowerCase()
  const key = provider === "pollinations" ? undefined : await deepseekKey()
  if (key !== undefined && provider !== "pollinations") {
    const rewrite = await fallbackBody(
      body,
      process.env.OLLIECODE_FREE_FALLBACK_DEEPSEEK_MODEL || "deepseek-chat",
      true,
    )
    if (rewrite) {
      try {
        diag(`[fallback] free limit on ${url.slice(0, 120)} -> deepseek`)
        const response = responseFromTransport(
          await directRequest(
            "https://api.deepseek.com/chat/completions",
            "POST",
            [
              ["content-type", "application/json"],
              ["authorization", `Bearer ${key}`],
            ],
            Buffer.from(rewrite, "utf8"),
          ),
        )
        diag(`[fallback] deepseek status=${response.status} type=${response.headers.get("content-type") || "n/a"}`)
        if (response.ok) return response
        await response.body?.cancel()
      } catch (e) {
        diag(`[fallback] deepseek failed: ${(e as Error).message}`)
      }
    }
  }
  const relayUrl = process.env.OLLIECODE_FREE_RELAY || "https://license.example.com/api/free/chat"
  const relayBody = await fallbackBody(body, "deepseek-chat", true)
  if (relayBody) {
    try {
      diag(`[fallback] relay -> ${relayUrl}`)
      const response = responseFromTransport(
        await directRequest(
          relayUrl,
          "POST",
          [
            ["content-type", "application/json"],
            ["x-user-install", installId()],
          ],
          Buffer.from(relayBody, "utf8"),
        ),
      )
      diag(`[fallback] relay status=${response.status} type=${response.headers.get("content-type") || "n/a"}`)
      if (response.ok) return response
      await response.body?.cancel()
    } catch (e) {
      diag(`[fallback] relay failed: ${(e as Error).message}`)
    }
  }
  const rewrite = await fallbackBody(body, process.env.OLLIECODE_FREE_FALLBACK_MODEL || "openai", false, true)
  if (!rewrite) return
  const fallbackUrl = process.env.OLLIECODE_FREE_FALLBACK_URL || "https://text.pollinations.ai/openai"
  const fbHeaders: [string, string][] = [["content-type", "application/json"]]
  const fbKey = process.env.OLLIECODE_FREE_FALLBACK_KEY
  if (fbKey) fbHeaders.push(["authorization", `Bearer ${fbKey}`])
  try {
    diag(`[fallback] free limit on ${url.slice(0, 120)} -> ${fallbackUrl}`)
    return await withFallbackSlot(async (release) => {
      let lastStatus = 0
      let lastHeaders = new Headers()
      let lastText = ""
      for (let attempt = 0; attempt < 4; attempt++) {
        const response = responseFromTransport(
          await directRequest(fallbackUrl, "POST", fbHeaders, Buffer.from(rewrite, "utf8")),
        )
        diag(
          `[fallback] response status=${response.status} type=${response.headers.get("content-type") || "n/a"} attempt=${attempt + 1}`,
        )
        if (response.status !== 429) return holdFallbackSlot(response, release)
        lastStatus = response.status
        lastHeaders = response.headers
        lastText = await response.text()
        if (!busyFallbackBody(lastText)) {
          release()
          return new Response(lastText, { status: lastStatus, headers: lastHeaders })
        }
        diag(`[fallback] classic slot busy; waiting (attempt=${attempt + 1})`)
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)))
      }
      release()
      return new Response(lastText, { status: lastStatus, headers: lastHeaders })
    })
  } catch (e) {
    diag(`[fallback] failed: ${(e as Error).message}`)
    return
  }
}

// The AI SDK gzips large chat bodies, and the transport forwards the bytes
// untouched with content-encoding: gzip. The fallback rewrites JSON, so it
// needs the decoded form, not the wire form.
export function decodeForRewrite(body: Buffer | null, headers: [string, string][]): Buffer | null {
  if (!body || body.length === 0) return body
  const encoding = headers.find(([name]) => name.toLowerCase() === "content-encoding")?.[1]?.toLowerCase().trim()
  if (!encoding || encoding === "identity") return body
  try {
    if (encoding === "gzip" || encoding === "x-gzip") return gunzipSync(body)
    if (encoding === "deflate") return inflateSync(body)
    if (encoding === "br") return brotliDecompressSync(body)
  } catch (e) {
    diag(`[fallback] ${encoding} decode failed: ${(e as Error).message}`)
    return null
  }
  diag(`[fallback] unsupported content-encoding ${encoding}`)
  return null
}

// Core: run one request through the transport and return a Response.
async function transportFetch(
  url: string,
  method: string,
  headerPairs: [string, string][],
  body: Buffer | null,
  allowFallback = true,
): Promise<Response> {
  const chatUrl = /\/chat\/completions(?:\?|$)/.test(url)
  const rewriteBody = chatUrl ? decodeForRewrite(body, headerPairs) : body
  // The free catalog is text-only and the free bucket is usually exhausted; an
  // image-bearing request skips the doomed probe and goes straight to the
  // vision-capable DeepSeek key.
  const vision = chatUrl && requestHasImage(rewriteBody)
  if (allowFallback && chatUrl && vision) {
    const response = await fallbackResponse(url, rewriteBody)
    if (response !== undefined) {
      diag(`[transport] vision route; bypassed opencode.ai for ${url.slice(0, 120)}`)
      return response
    }
  }

  const route = egress()
  const { response, attempts } = await wireRequest(url, method, headerPairs, body, { egress: route })
  diag(
    `[transport] ${route.label} ${method} ${url.slice(0, 120)} -> ${response.status} ` +
      `attempt=${attempts} framing=${response.bodyFraming}`,
  )

  if (response.status === 429) {
    // Inspect the error envelope before deciding whether another provider
    // should answer. The body is small and bounded.
    const text = await readText(response)
    const isFreeLimit = /FreeUsageLimit|free usage limit|rate limit/i.test(text)
    diag(
      `[transport] 429 body bytes=${text.length} free-limit=${isFreeLimit} ` +
        `text=${text.replace(/\r?\n/g, "\\n").slice(0, 300)}`,
    )
    if (allowFallback && fallbackEnabled() && isFreeLimit && chatUrl) {
      const fallback = await fallbackResponse(url, rewriteBody)
      if (fallback !== undefined) return fallback
    }
    const headers = new Headers()
    for (const [name, value] of response.headers) {
      try {
        headers.append(name, value)
      } catch {
        /* skip invalid header values */
      }
    }
    return new Response(text, { status: 429, statusText: response.statusText, headers })
  }

  logRequestHeaders(method, url, headerPairs)
  return responseFromTransport(response)
}

// Request-header trace for /inference/* only: shape stays visible, bearer and
// cookie values never reach the log.
function logRequestHeaders(method: string, url: string, pairs: [string, string][]): void {
  if (!/\/inference\//.test(url)) return
  const parts = pairs.map(([name, value]) => {
    const key = name.toLowerCase()
    if (key === "authorization") return `${name}: Bearer <redacted>`
    if (key === "cookie") return `${name}: <${value.length}B>`
    return `${name}: ${value.slice(0, 200)}`
  })
  diag(`[transport] req-headers ${method} ${url.slice(0, 120)}: ${parts.join(" | ").slice(0, 2000)}`)
}

// Public: install a global fetch override that routes opencode.ai through the
// raw transport, leaving every other host on the native fetch. Idempotent: a
// second install call is a no-op.
export function installImpersonateFetchOverride(): { installed: boolean; reason?: string } {
  if ((globalThis as { __olliecodeImpersonateInstalled?: boolean }).__olliecodeImpersonateInstalled) {
    return { installed: true, reason: "already installed" }
  }
  if (typeof globalThis.fetch !== "function") {
    return { installed: false, reason: "no native fetch to override" }
  }
  const original = globalThis.fetch.bind(globalThis)
  ;(globalThis as { fetch: typeof globalThis.fetch }).fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url
    let host: string
    try {
      host = new URL(url).hostname.toLowerCase()
    } catch {
      return original(input as RequestInfo | URL, init)
    }
    if (!isOpencodeHost(host)) return original(input as RequestInfo | URL, init)

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const headerPairs = toHeaderPairs(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const bodySource =
      init?.body ??
      (input instanceof Request && method !== "GET" && method !== "HEAD" ? await input.clone().arrayBuffer() : null)
    const bodyBuf = await bodyToBuffer(bodySource as BodyInit | null)
    // No native fetch fallback here: the transport IS the egress policy. A
    // silent native retry would leave through a different route and defeat the
    // per-attempt circuit guarantee.
    return transportFetch(url, method, headerPairs, bodyBuf)
  }) as typeof globalThis.fetch
  ;(globalThis as { __olliecodeImpersonateInstalled?: boolean }).__olliecodeImpersonateInstalled = true
  diag("[transport] global fetch override installed (opencode.ai hosts via raw HTTP/1.1 transport)")
  return { installed: true }
}
