import { Effect, Option } from "effect"
import { resolveProxy } from "@opencode/core/olliecode/proxy"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.proxy,
  Effect.fn("cli.olliecode.proxy")(function* (input) {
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
    const provider = Option.getOrUndefined(input.provider)
    const proxy = resolveProxy(loaded.settings.proxy, { url: input.url, providerID: provider })
    process.stdout.write(proxy === undefined ? "direct\n" : `${proxy}\n`)
  }),
)
