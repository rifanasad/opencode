import { Effect } from "effect"
import { loadIdentity, resetIdentity } from "@opencode/core/olliecode/identity"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings, printJson } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.identity,
  Effect.fn("cli.olliecode.identity")(function* (input) {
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
    if (loaded.settings.identity?.enabled === false && !input.reset) {
      process.stderr.write("installation identity is disabled in settings\n")
      process.exitCode = 1
      return
    }
    const record = input.reset
      ? resetIdentity({ dir: loaded.global.data })
      : loadIdentity({ dir: loaded.global.data })
    if (input.json) {
      printJson(record)
      return
    }
    process.stdout.write(`install id: ${record.installId}\ncreated:    ${record.createdAt}\n`)
  }),
)
