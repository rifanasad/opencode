import { Effect, Option } from "effect"
import fs from "node:fs"
import { Global } from "@opencode/util/global"
import {
  MAX_CONTENT,
  readInstructions,
  resetContent,
  savePreset,
  setContent,
  setEnabled,
  setMode,
  usePreset,
} from "@opencode/core/olliecode/instructions"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { printJson } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.instructions,
  Effect.fn("cli.olliecode.instructions")(function* (input) {
    const global = yield* Global.Service
    const fail = (message: string) => {
      process.stderr.write(`${message}\n`)
      process.exitCode = 1
    }

    if (input.enable && input.disable) {
      fail("--enable and --disable cannot be combined")
      return
    }

    let state = readInstructions(global.data)
    try {
      if (input.enable) state = setEnabled(global.data, true)
      if (input.disable) state = setEnabled(global.data, false)
      if (Option.isSome(input.mode)) state = setMode(global.data, input.mode.value)

      let content: string | undefined
      if (Option.isSome(input.file)) {
        content = fs.readFileSync(input.file.value, "utf8")
      } else if (Option.isSome(input.text)) {
        content = input.text.value
      }
      if (content !== undefined) {
        if (content.length > MAX_CONTENT) {
          fail(`instruction content exceeds ${MAX_CONTENT} characters`)
          return
        }
        state = setContent(global.data, content)
      }

      if (Option.isSome(input.preset)) state = usePreset(global.data, input.preset.value)
      if (Option.isSome(input["save-preset"])) {
        const value = content ?? state.content
        if (value === undefined) {
          fail("--save-preset needs --file, --text, or existing custom content")
          return
        }
        savePreset(global.data, input["save-preset"].value, value)
        state = readInstructions(global.data)
      }
      if (input.reset) state = resetContent(global.data)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
      return
    }

    if (input.json) {
      printJson({ ...state, contentLength: state.content?.length ?? 0 })
      return
    }
    process.stdout.write(`enabled: ${state.enabled}\n`)
    process.stdout.write(`mode:    ${state.mode}\n`)
    process.stdout.write(`content: ${state.content === undefined ? "bundled workspace file" : `${state.content.length} characters`}\n`)
    process.stdout.write(`presets: ${state.presets.length}\n`)
    for (const preset of state.presets) process.stdout.write(`  ${preset.id}  ${preset.name}\n`)
  }),
)
