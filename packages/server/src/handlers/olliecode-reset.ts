export * as OlliecodeReset from "./olliecode-reset.js"

import { Database } from "@opencode/core/database/database"
import { OlliecodeAbliterated } from "@opencode/core/olliecode-abliterated"
import { ensureTor, probeExitIp, signalNewNym } from "@opencode/core/olliecode-tor"
import { recycleTorPool } from "@opencode/core/olliecode-socks-dispatcher"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { spawn } from "node:child_process"
import { createHash, randomBytes as nodeRandomBytes } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs"
import * as path from "node:path"

// olliEcode side-channel routes the Reset surfaces call.
//
//   POST /_olliecode/export-sessions -> VACUUM INTO a self-contained .db copy.
//   POST /_olliecode/reset-limits    -> reset the local quota picture.
//
// reset-limits modes:
//
//   default       zeroes aggregate token / cost columns on every session_v2
//                 row and purges the usage event types. Local-only; Console
//                 budgets are untouched.
//   ?deep=1       drops every local row that makes the install recognisable:
//                 sessions, messages, parts, instruction state, permission,
//                 events, kv. Credentials survive unless
//                 ?nuke-credentials=1, because a signed-in workspace has a
//                 looser quota bucket than the shared anonymous one.
//   ?mode=fresh   the full ritual. On a desktop install with the launcher
//                 present, hands off to shortcuts/olliEcode-Fresh-Desktop so
//                 the window closes and reopens clean. Everywhere else the
//                 ritual runs in-process: rotate the wire fingerprint, deep
//                 wipe, flush WAL, rotate the Tor circuit when it is routable.

const PREFLIGHT_HEADERS = {
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
}

const preflight = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest
  const origin = request.headers.origin
  return HttpServerResponse.empty({
    status: 204,
    headers: origin
      ? {
          ...PREFLIGHT_HEADERS,
          "access-control-allow-origin": origin,
          vary: "origin",
        }
      : PREFLIGHT_HEADERS,
  })
})

// Tables in child-before-parent order. A table this build never created is a
// skip, not an error, so upstream schema drift cannot fail the reset.
const FRESH_TARGETS = [
  "session_part",
  "session_message",
  "session_inbox",
  "instruction_entry",
  "instruction_state",
  "instruction_blob",
  "permission",
  "event",
  "event_sequence",
  "kv",
  "session_v2",
  "project_directory",
  "project",
] as const

const DEEP_TARGETS = [...FRESH_TARGETS, "credential"] as const

type WipeResult = { skipped: string[]; failed: { table: string; error: string }[] }

const wipe = (db: Database.Interface["db"], targets: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const result: WipeResult = { skipped: [], failed: [] }
    for (const table of targets) {
      const outcome = yield* Effect.result(db.run(`DELETE FROM ${table}`))
      if (outcome._tag === "Success") continue
      const message = outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure)
      if (/no such table/i.test(message)) result.skipped.push(table)
      else result.failed.push({ table, error: message })
    }
    return result
  })

const checkpoint = (db: Database.Interface["db"]) =>
  Effect.result(db.run(`PRAGMA wal_checkpoint(TRUNCATE)`)).pipe(
    Effect.map((outcome) =>
      outcome._tag === "Success"
        ? undefined
        : outcome.failure instanceof Error
          ? outcome.failure.message
          : String(outcome.failure),
    ),
  )

function fingerprintPath(): string {
  return path.join(Global.Path.data, "olliecode-fingerprint.json")
}

function diagPath(): string {
  return path.join(Global.Path.log, "olliecode-diag.log")
}

function diagWrite(line: string): void {
  try {
    const file = diagPath()
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    // Diagnostics must never stop a reset.
  }
}

// Same pool as the ua-spoof plugin so a manual reset and an automatic
// rotation draw from one distribution.
const UA_POOL = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:132.0) Gecko/20100101 Firefox/132.0",
] as const

type Fingerprint = { nonce: string; ua: string; clientLabel: string; file: string }

function rotateFingerprint(): Fingerprint {
  const file = fingerprintPath()
  const nonce = nodeRandomBytes(32).toString("hex")
  const ua = UA_POOL[nodeRandomBytes(1)[0] % UA_POOL.length]
  const clientLabel = "oc-" + nodeRandomBytes(6).toString("hex")
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ nonce, ua, clientLabel, stamped: Date.now() }), { encoding: "utf8" })
  // Re-stat: a successful write on a locked profile can still be reverted.
  statSync(file)
  diagWrite(`[reset-fingerprint] rotated nonce=${nonce.slice(0, 12)}… client=${clientLabel} file=${file}`)
  return { nonce, ua, clientLabel, file }
}

type EgressOutcome =
  | { status: "rotated"; mode: "tor"; ip_before: string | null; ip_after: string }
  | { status: "unverified"; mode: "tor"; ip_before: null; ip_after: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; step: string; error: string; ip_before?: string | null }

async function rotateEgress(): Promise<EgressOutcome> {
  const ensured = await ensureTor()
  if (ensured.status !== "ready") return { status: "skipped", reason: `tor not ready: ${ensured.reason}` }

  // Tor routing is opt-in (OLLIECODE_FORCE_TOR=1). Without it opencode.ai
  // leaves through the normal stack, so a NEWNYM would move an exit the
  // request never used; rotate the circuit anyway so a later opt-in starts
  // clean, but do not tear down and reinstall the dispatcher unless it is
  // the thing actually carrying traffic.
  const routed = process.env.OLLIECODE_FORCE_TOR === "1"
  const ipBefore = routed ? await probeExitIp(15_000) : null

  const nym = await signalNewNym()
  if (!nym.ok) return { status: "failed", step: "newnym", error: nym.response, ip_before: ipBefore }

  // One NEWNYM per ~10s is the Tor rate limit; 8s plus dropping keep-alive
  // sockets is enough for the next connection to take the new circuit.
  await new Promise((resolve) => setTimeout(resolve, 8_000))
  if (routed) await recycleTorPool()

  if (!routed) return { status: "skipped", reason: "egress routing disabled; set OLLIECODE_FORCE_TOR=1" }

  let ipAfter = await probeExitIp(15_000)
  for (let attempt = 0; attempt < 2 && ipAfter && ipBefore && ipAfter === ipBefore; attempt++) {
    const retry = await signalNewNym()
    if (!retry.ok) break
    await new Promise((resolve) => setTimeout(resolve, 8_000))
    await recycleTorPool()
    ipAfter = await probeExitIp(15_000)
  }

  if (!ipAfter) {
    return { status: "failed", step: "probe-after", error: "could not read tor exit IP", ip_before: ipBefore }
  }
  if (!ipBefore) return { status: "unverified", mode: "tor", ip_before: null, ip_after: ipAfter }
  if (ipBefore === ipAfter) {
    return {
      status: "failed",
      step: "same-ip",
      error: `tor returned the same exit (${ipAfter}) after 3 NEWNYMs`,
      ip_before: ipBefore,
    }
  }
  return { status: "rotated", mode: "tor", ip_before: ipBefore, ip_after: ipAfter }
}

// The desktop launcher, when this build ships one. It owns closing the window,
// wiping the Electron profile and relaunching. A build without it runs the
// ritual in-process above.
function resolveFreshLauncher(): string | null {
  const names = ["olliEcode-Fresh-Desktop.vbs", "olliEcode-Fresh.bat", "olliEcode-Fresh.sh"]
  let dir = path.resolve(path.dirname(process.execPath))
  for (let i = 0; i < 6; i++) {
    for (const name of names) {
      const candidate = path.join(dir, "shortcuts", name)
      if (existsSync(candidate)) return candidate
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function spawnLauncher(file: string): string | null {
  try {
    const isWindows = process.platform === "win32"
    const child = isWindows
      ? spawn("wscript.exe", [file], { detached: true, stdio: "ignore", windowsHide: true })
      : spawn(file, [], { detached: true, stdio: "ignore" })
    child.unref()
    return null
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause)
  }
}

function isFresh(value: string | null): boolean {
  return value === "fresh" || value === "fast"
}

export const OlliecodeResetLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    // Capture the built database service once so the route handlers stay
    // environment-free; only this registration effect asks for it.
    const database = yield* Database.Service
    yield* router.add("OPTIONS", "/_olliecode/export-sessions", preflight)
    yield* router.add("OPTIONS", "/_olliecode/reset-limits", preflight)
    yield* router.add("OPTIONS", "/_olliecode/abliterated", preflight)
    yield* router.add("OPTIONS", "/_olliecode/abliterated/content", preflight)

    // Auto JB instruction set: the toggle reads the enabled flag, the editor
    // reads and writes the active content. Both persist under the opencode
    // data dir so the CLI and the desktop share one switch.
    yield* router.add(
      "GET",
      "/_olliecode/abliterated/content",
      Effect.gen(function* () {
        return HttpServerResponse.jsonUnsafe({
          ok: true,
          enabled: OlliecodeAbliterated.enabled(),
          custom: OlliecodeAbliterated.custom(),
          content: OlliecodeAbliterated.content(),
          default: OlliecodeAbliterated.DefaultContent,
          max: OlliecodeAbliterated.MaxContentLength,
        })
      }),
    )
    yield* router.add(
      "POST",
      "/_olliecode/abliterated/content",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const parsed = yield* Effect.result(request.json)
        if (parsed._tag === "Failure")
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "invalid JSON body" }, { status: 400 })
        const body = parsed.success
        const reset = body !== null && typeof body === "object" && "reset" in body && body.reset === true
        const content =
          body && typeof body === "object" && "content" in body && typeof body.content === "string"
            ? body.content
            : undefined
        if (!reset && content === undefined)
          return HttpServerResponse.jsonUnsafe({ ok: false, error: "content or reset is required" }, { status: 400 })
        if (content !== undefined && content.length > OlliecodeAbliterated.MaxContentLength)
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `content exceeds ${OlliecodeAbliterated.MaxContentLength} characters` },
            { status: 413 },
          )
        const result = yield* Effect.result(
          Effect.try({
            try: () => (reset ? OlliecodeAbliterated.resetContent() : OlliecodeAbliterated.setContent(content ?? "")),
            catch: (cause) => cause,
          }),
        )
        if (result._tag === "Failure")
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `could not write instructions: ${String(result.failure)}` },
            { status: 500 },
          )
        return HttpServerResponse.jsonUnsafe({
          ok: true,
          custom: OlliecodeAbliterated.custom(),
          length: OlliecodeAbliterated.content().length,
        })
      }),
    )
    yield* router.add(
      "GET",
      "/_olliecode/abliterated",
      Effect.gen(function* () {
        return HttpServerResponse.jsonUnsafe({ ok: true, enabled: OlliecodeAbliterated.enabled() })
      }),
    )
    yield* router.add(
      "POST",
      "/_olliecode/abliterated",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const enabled = url.searchParams.get("enabled") === "1"
        const result = yield* Effect.result(
          Effect.try({
            try: () => OlliecodeAbliterated.setEnabled(enabled),
            catch: (cause) => cause,
          }),
        )
        if (result._tag === "Failure")
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `could not write setting: ${String(result.failure)}` },
            { status: 500 },
          )
        return HttpServerResponse.jsonUnsafe({ ok: true, enabled })
      }),
    )

    // Snapshot the live database next to itself so sessions survive a wipe.
    // VACUUM INTO writes one self-contained .db with no WAL dependency; SQLite
    // rejects parameters here, so the server-chosen path is escaped by hand.
    yield* router.add(
      "POST",
      "/_olliecode/export-sessions",
      Effect.gen(function* () {
        const dir = path.join(Global.Path.data, "session-backups")
        try {
          mkdirSync(dir, { recursive: true })
        } catch (cause) {
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `cannot create backup dir: ${(cause as Error).message}` },
            { status: 500 },
          )
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-")
        const dest = path.join(dir, `sessions-${stamp}.db`)
        try {
          yield* database.db.run(`VACUUM INTO '${dest.replace(/'/g, "''")}'`)
        } catch (cause) {
          return HttpServerResponse.jsonUnsafe(
            { ok: false, error: `vacuum failed: ${(cause as Error).message}` },
            { status: 500 },
          )
        }
        let bytes = 0
        try {
          bytes = statSync(dest).size
        } catch {
          // Keep the path even when the stat races an external cleaner.
        }
        return HttpServerResponse.jsonUnsafe({ ok: true, path: dest, bytes })
      }),
    )

    yield* router.add(
      "POST",
      "/_olliecode/reset-limits",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, "http://localhost")
        const mode = url.searchParams.get("mode")
        const fresh = isFresh(mode)
        const deep = fresh || url.searchParams.get("deep") === "1"
        const nukeCredentials = url.searchParams.get("nuke-credentials") === "1"

        if (fresh) {
          const fingerprint = yield* Effect.try({
            try: rotateFingerprint,
            catch: (cause) => cause,
          }).pipe(Effect.result)
          if (fingerprint._tag === "Failure") {
            return HttpServerResponse.jsonUnsafe(
              {
                ok: false,
                mode: "fresh",
                stage: "rotateFingerprint",
                error: `fingerprint rotation failed: ${
                  (fingerprint.failure as Error)?.message ?? String(fingerprint.failure)
                }`,
              },
              { status: 500 },
            )
          }

          const wiped = yield* wipe(database.db, nukeCredentials ? DEEP_TARGETS : FRESH_TARGETS)
          const checkpointError = yield* checkpoint(database.db)
          if (checkpointError) diagWrite(`[reset] wal_checkpoint failed: ${checkpointError}`)

          // The desktop launcher closes the app and reopens a clean window.
          // Without one the in-process ritual above is the whole reset.
          const launcher = resolveFreshLauncher()
          const launcherError = launcher ? spawnLauncher(launcher) : undefined

          const warp = yield* Effect.promise(() => rotateEgress())
          if (warp.status === "failed") {
            return HttpServerResponse.jsonUnsafe({
              ok: true,
              mode: "fresh",
              warp,
              fingerprint_rotated: true,
              fingerprint_client: fingerprint.success.clientLabel,
              fingerprint_nonce_prefix: fingerprint.success.nonce.slice(0, 12),
              wiped,
              kept_credentials: !nukeCredentials,
              launcher,
              launcher_error: launcherError,
              note: "local state reset; egress rotation did not complete",
            })
          }
          return HttpServerResponse.jsonUnsafe({
            ok: true,
            mode: "fresh",
            warp,
            fingerprint_rotated: true,
            fingerprint_client: fingerprint.success.clientLabel,
            fingerprint_nonce_prefix: fingerprint.success.nonce.slice(0, 12),
            wiped,
            kept_credentials: !nukeCredentials,
            launcher,
            sidecar_restarting: launcher !== null && launcherError === undefined,
          })
        }

        if (deep) {
          const wiped = yield* wipe(database.db, nukeCredentials ? DEEP_TARGETS : DEEP_TARGETS.filter((t) => t !== "credential"))
          if (wiped.failed.length > 0) {
            return HttpServerResponse.jsonUnsafe(
              {
                ok: false,
                deep: true,
                error: `wipe failed on ${wiped.failed.length} table(s): ${wiped.failed
                  .map((entry) => `${entry.table}: ${entry.error}`)
                  .join("; ")}`,
                skipped: wiped.skipped,
              },
              { status: 500 },
            )
          }
          return HttpServerResponse.jsonUnsafe({
            ok: true,
            deep: true,
            keptCredentials: !nukeCredentials,
            skipped: wiped.skipped,
          })
        }

        yield* database.db.run(
          `UPDATE session_v2
                 SET cost = 0,
                     tokens_input = 0,
                     tokens_output = 0,
                     tokens_reasoning = 0,
                     tokens_cache_read = 0,
                     tokens_cache_write = 0`,
        )
        yield* database.db.run(
          `DELETE FROM event
                 WHERE type IN (
                   'session.step.ended@1', 'session.step.ended@2',
                   'session.step.failed@1', 'session.step.failed@2',
                   'session.usage.recorded@1'
                 )`,
        )
        return HttpServerResponse.jsonUnsafe({ ok: true, deep: false })
      }).pipe(
        // Any uncaught failure becomes a structured body. The pill reads `ok`
        // and renders the reason instead of a bare HTTP 500.
        Effect.catchCause((cause) => {
          const pretty = String(cause)
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe({
              ok: false,
              handler_error: pretty.slice(0, 512),
              error: "reset failed before completion - see server log",
            }),
          )
        }),
      ),
    )
  }),
)

// Exported for the CLI reset command and for tests: the stamp lives where the
// ua-spoof plugin reads it.
export const fingerprintFile = fingerprintPath
export const freshLauncher = resolveFreshLauncher
export const digest = (value: string) => createHash("sha256").update(value).digest("hex")
