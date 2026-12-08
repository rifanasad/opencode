export * as OlliecodeAutoAgentsPlugin from "./olliecode-auto-agents.js"

import { SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { Location } from "../location.js"
import { activeContent, activeSource, renderProjectInstructions } from "../olliecode/instructions.js"

// olliEcode auto-agents: re-reads the active project instruction set on every
// model request and appends it to the system prompt. Belt-and-braces on top of
// the ConfigInstructionPlugin -> InstructionDiscovery pipeline.
//
// Why this exists on top of the existing path:
//   `session/compaction.ts` tells the summarizer to leave out "repository
//   conventions, instruction files such as AGENTS.md" and relies on "the next
//   agent receives current versions of all of these separately." That separate
//   delivery is the Instructions system, which merges many sources through
//   diff rendering: when the file hasn't changed since the last request, the
//   renderer may send only a diff, or nothing at all. After compaction the
//   model has no textual record of the previous rendering, so a "no changes"
//   diff reads as "no instructions". This plugin removes that risk: every
//   request carries the full content as its own system part, tagged so the
//   model knows where it came from and that it was reloaded fresh.
//
// The active set is one of:
//   - the bundled Auto JB instruction set, when the abliterated toggle is on,
//   - the user's custom set,
//   - the workspace AGENTS.md.
//
// Failures (missing file, permission denied) are swallowed - the request still
// goes out, we never block a step on a missing AGENTS.md. Hooks: `context`
// (every normal step), `compaction` (the summary step itself), `generate`
// (one-off generate calls). Title generation is skipped.

export const Plugin = define({
  id: "olliecode.prompt.auto-agents",
  effect: Effect.fn("OlliecodeAutoAgentsPlugin")(function* (ctx) {
    const location = yield* Location.Service
    const global = yield* Global.Service
    const workspace = location.project.directory

    const hook = (event: SessionHooks["context"] | SessionHooks["compaction"] | SessionHooks["generate"]) =>
      Effect.gen(function* () {
        const content = activeContent(global.data, workspace)
        if (content === undefined || content.trim() === "") {
          yield* Effect.logInfo("olliecode-auto-agents: no active instructions", { data: global.data, workspace })
          return
        }
        yield* Effect.logInfo("olliecode-auto-agents: injecting instructions", {
          length: content.length,
          source: activeSource(global.data, workspace),
        })
        event.system.push(
          SystemPart.make(renderProjectInstructions(content, activeSource(global.data, workspace))),
        )
      }).pipe(Effect.catchCause(() => Effect.void))

    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
})
