import { Effect } from "effect"
import { validateSettings } from "@opencode/core/olliecode/settings"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.validate,
  Effect.fn("cli.olliecode.validate")(function* () {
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
    const problems = validateSettings(loaded.settings)
    if (problems.length === 0) {
      process.stdout.write("settings are valid\n")
      return
    }
    for (const problem of problems) process.stderr.write(`${problem}\n`)
    process.exitCode = 1
  }),
)
