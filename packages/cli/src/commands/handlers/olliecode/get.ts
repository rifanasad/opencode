import { Effect } from "effect"
import { getValue } from "@opencode/core/olliecode/settings"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings, printJson } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.get,
  Effect.fn("cli.olliecode.get")(function* (input) {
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
    const value = getValue(loaded.settings, input.key)
    if (value === undefined) {
      process.stderr.write(`${input.key} is not set\n`)
      process.exitCode = 1
      return
    }
    if (typeof value === "object") printJson(value)
    else process.stdout.write(`${String(value)}\n`)
  }),
)
