import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { formatSettings, loadSettings, printJson, printLines } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.show,
  Effect.fn("cli.olliecode.show")(function* (input) {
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
    if (input.json) {
      printJson(loaded.settings)
      return
    }
    printLines(formatSettings(loaded.settings))
    if (loaded.migrated) process.stderr.write("settings were migrated to the current version\n")
  }),
)
