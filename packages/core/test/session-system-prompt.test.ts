import { expect, test } from "bun:test"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"

test("renders the default system prompt instructions", () => {
  const prompt = SessionSystemPrompt.make(["edit", "read", "shell"])
  expect(prompt).not.toContain("${OPENCODE_TOOL_GUIDANCE}")
  expect(prompt).toContain("Use the edit tool for targeted changes to existing text files")
  expect(prompt).not.toContain("load every matching skill with the skill tool")
})

test("tells the model to load matching skills when the skill tool is available", () => {
  const prompt = SessionSystemPrompt.make(["read", "skill"])
  expect(prompt).toContain("Before starting work, check `<available_skills>` and load every matching skill with the skill tool.")
})
