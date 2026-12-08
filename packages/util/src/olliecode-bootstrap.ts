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
// Two things happen here:
//   - The olliEcode transport owns every opencode.ai request: `FORCE_TOR=1`
//     dials through Tor (OLLIECODE_TOR_HOST / OLLIECODE_TOR_SOCKS_PORT), a
//     proxy URL dials through that proxy, otherwise the request goes direct.
//     Tor is handled inside the transport, not by wrapping fetch again.
//   - MCP tools default to direct exposure instead of Code Mode, because
//     weaker free models do not reliably write Code Mode JavaScript.
//
// Everything else keeps the native fetch untouched, so BYOK providers, LAN
// endpoints and local tools stay on their direct path.

import { appendFileSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname as pathDirname, join as pathJoin } from "node:path"
import { installImpersonateFetchOverride } from "./olliecode-impersonate-fetch.js"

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


// Report what the runtime sees in its proxy environment. Bun's native fetch
// reads HTTP_PROXY / HTTPS_PROXY / ALL_PROXY directly, so an env-level proxy
// needs no code. OLLIECODE_FORCE_TOR is handled inside the transport.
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

// olliEcode transport for opencode.ai: dial policy, TLS profile, raw HTTP/1.1,
// bounded headers and a streaming body. Every other host keeps native fetch.
;(function patchImpersonate() {
  try {
    const result = installImpersonateFetchOverride()
    diag(`[bootstrap-impersonate] install result: ${JSON.stringify(result)}`)
  } catch (error) {
    diag(`[bootstrap-impersonate] FAILED: ${(error as Error).message}`)
  }
})()
