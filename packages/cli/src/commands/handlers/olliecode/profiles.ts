import { Effect } from "effect"
import { listProfiles } from "@opencode/core/olliecode/prompts"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings, printJson, printLines } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.profiles,
  Effect.fn("cli.olliecode.profiles")(function* (input) {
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
    const profiles = listProfiles(loaded.settings.prompts)
    if (input.json) {
      printJson(profiles)
      return
    }
    if (profiles.length === 0) {
      process.stdout.write("no prompt profiles configured\n")
      return
    }
    printLines(
      profiles.map(
        (profile) =>
          `${profile.key}\t${profile.enabled ? "enabled" : "disabled"}\t${profile.name}` +
          (loaded.settings.prompts?.active === profile.key ? "\tactive" : ""),
      ),
    )
  }),
)
