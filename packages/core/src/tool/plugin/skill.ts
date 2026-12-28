export * as SkillTool from "./skill.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Skill } from "../../skill.js"
import { Permission } from "../../permission.js"

export const name = "skill"

export const Input = Schema.Struct({
  id: Skill.ID.annotate({
    description: "The exact skill ID from <available_skills>, or the ID of a skill the user explicitly references",
  }),
})

export const Output = Schema.Struct({
  directory: Schema.String,
  content: Schema.String,
})
export const description = [
  "Load a specialized skill's full instructions and resources into the current conversation.",
  "",
  "Before starting a task, check the available skills list in the system prompt and load every skill whose description matches the work. Matching skills provide required guidance that must be loaded before acting.",
  "Use the exact <id> value from <available_skills>, or the ID of a skill the user explicitly references.",
].join("\n")

export const toModelOutput = Skill.toModelOutput

const unableToLoad = (name: string, error?: unknown) =>
  new ToolFailure({ message: `Unable to load skill ${name}`, error })

export const Plugin = {
  id: "opencode.tool.skill",
  effect: Effect.fn("SkillTool.Plugin")(function* (ctx: Context) {
    const fs = yield* FSUtil.Service
    const skills = yield* Skill.Service
    const permission = yield* Permission.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const skill = yield* skills
                .resolve(input.id)
                .pipe(Effect.mapError((error) => unableToLoad(input.id, error)))
              if (!skill) return yield* unableToLoad(input.id)
              return yield* Effect.gen(function* () {
                yield* permission.assert({
                  action: name,
                  ...(yield* skills.approval(skill.id)),
                  ...Permission.invocation(context),
                })
                const { directory, output: content } = yield* Skill.prepare(
                  fs,
                  { ...skill, content: yield* skills.instructions(skill.id) },
                  yield* skills.files(skill.id),
                )
                return {
                  output: { directory, content },
                  content,
                  metadata: { name: skill.name, directory },
                }
              }).pipe(Effect.mapError((error) => unableToLoad(input.id, error)))
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
