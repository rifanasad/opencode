import { Effect } from "effect"
import { proxyEnvironment } from "@opencode/core/olliecode/proxy"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings } from "./shared"

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export default Runtime.handler(
  Commands.commands.olliecode.commands.env,
  Effect.fn("cli.olliecode.env")(function* () {
    const loaded = yield* loadSettings().pipe(
      Effect.catch((error: Error) =>
        Effect.sync(() => {
          process.stderr.write(`${error.message}\n`)
          process.exitCode = 1
          return undefined
        }),
      ),
    )
    if (!loaded) return
    const env = proxyEnvironment(loaded.settings.proxy, {
      noProxy: [process.env.NO_PROXY, process.env.no_proxy].filter((value): value is string => Boolean(value)),
    })
    if (Object.keys(env).length === 0) {
      process.stderr.write("proxy is disabled or unconfigured\n")
      process.exitCode = 1
      return
    }
    for (const [key, value] of Object.entries(env)) {
      process.stdout.write(`export ${key}=${quote(value)}\n`)
      process.stdout.write(`export ${key.toLowerCase()}=${quote(value)}\n`)
    }
  }),
)
