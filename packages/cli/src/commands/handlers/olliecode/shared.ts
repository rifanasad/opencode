import { defaults, readSettings, writeSettings, type OlliecodeSettings } from "@opencode/core/olliecode/settings"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"

export const loadSettings = Effect.fn("cli.olliecode.load")(function* () {
  const global = yield* Global.Service
  const stored = readSettings(global.config)
  if (stored.type === "error") {
    return yield* Effect.fail(new Error(`cannot read ${global.config}/olliecode.json: ${stored.reason}`))
  }
  return {
    global,
    settings: stored.type === "ok" ? stored.document.settings : defaults(),
    migrated: stored.type === "ok" ? stored.migrated : false,
  }
})

export function saveSettings(dir: string, settings: OlliecodeSettings) {
  return Effect.sync(() => writeSettings(dir, settings))
}

export function printJson(value: unknown) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

export function printLines(lines: readonly string[]) {
  process.stdout.write(`${lines.join("\n")}\n`)
}

export function formatSettings(settings: OlliecodeSettings): string[] {
  const lines: string[] = []
  const walk = (value: unknown, prefix: string) => {
    if (value === undefined) return
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) walk(child, prefix === "" ? key : `${prefix}.${key}`)
      return
    }
    lines.push(`${prefix} = ${Array.isArray(value) ? JSON.stringify(value) : String(value)}`)
  }
  walk(settings, "")
  return lines
}
