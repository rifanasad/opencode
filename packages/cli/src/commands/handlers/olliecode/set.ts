import { Effect } from "effect"
import { setValue, validateSettings } from "@opencode/core/olliecode/settings"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings, saveSettings } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.set,
  Effect.fn("cli.olliecode.set")(function* (input) {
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
    const result = setValue(loaded.settings, input.key, input.value)
    if (!result.ok) {
      process.stderr.write(`${result.reason}\n`)
      process.exitCode = 1
      return
    }
    yield* saveSettings(loaded.global.config, result.settings)
    process.stdout.write(`${input.key} = ${input.value}\n`)
    for (const problem of validateSettings(result.settings)) {
      process.stderr.write(`warning: ${problem}\n`)
    }
  }),
)
