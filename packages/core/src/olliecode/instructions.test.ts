import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  MAX_CONTENT,
  activeContent,
  activeSource,
  defaults,
  deletePreset,
  instructionPath,
  readInstructions,
  resetContent,
  savePreset,
  setContent,
  setEnabled,
  setMode,
  usePreset,
  writeInstructions,
  renderProjectInstructions,
} from "./instructions"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "olliecode-instructions-"))
}

describe("instruction state", () => {
  test("defaults to injecting the workspace AGENTS.md", () => {
    const dir = tempDir()
    const workspace = tempDir()
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "Project rules.")
    expect(readInstructions(dir)).toEqual(defaults())
    expect(defaults().enabled).toBe(true)
    expect(activeContent(dir, workspace)).toBe("Project rules.")
    expect(activeContent(dir, "/workspace")).toBeUndefined()
  })

  test("round-trips and keeps owner-only permissions", () => {
    const dir = tempDir()
    const state = writeInstructions(dir, { ...defaults(), enabled: true, mode: "custom", content: "Use tabs." })
    expect(state).toMatchObject({ enabled: true, mode: "custom", content: "Use tabs." })
    expect(readInstructions(dir)).toMatchObject({ enabled: true, mode: "custom", content: "Use tabs." })
    expect(fs.statSync(instructionPath(dir)).mode & 0o777).toBe(0o600)
  })

  test("reads the workspace AGENTS.md and honours the disable switch", () => {
    const dir = tempDir()
    const workspace = tempDir()
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "  Project rules.  ")
    expect(activeContent(dir, workspace)).toBe("Project rules.")
    setEnabled(dir, false)
    expect(activeContent(dir, workspace)).toBeUndefined()
    setEnabled(dir, true)
    expect(activeContent(dir, workspace)).toBe("Project rules.")
    expect(activeSource(dir, workspace)).toBe(path.join(workspace, "AGENTS.md"))
  })

  test("custom content wins over the workspace file", () => {
    const dir = tempDir()
    const workspace = tempDir()
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "Project rules.")
    setEnabled(dir, true)
    setContent(dir, "Custom rules.")
    expect(activeContent(dir, workspace)).toBe("Custom rules.")
    expect(activeSource(dir, workspace)).toBe("custom://olliecode/AGENTS.md")
    resetContent(dir)
    expect(activeContent(dir, workspace)).toBe("Project rules.")
  })

  test("empty custom content injects nothing", () => {
    const dir = tempDir()
    const workspace = tempDir()
    fs.writeFileSync(path.join(workspace, "AGENTS.md"), "Project rules.")
    setEnabled(dir, true)
    setMode(dir, "custom")
    setContent(dir, "   ")
    expect(activeContent(dir, workspace)).toBeUndefined()
  })

  test("rejects oversized content", () => {
    const dir = tempDir()
    expect(() => setContent(dir, "x".repeat(MAX_CONTENT + 1))).toThrow()
  })

  test("recovers from malformed state", () => {
    const dir = tempDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(instructionPath(dir), "{")
    expect(readInstructions(dir)).toEqual(defaults())
  })

  test("renders the reference project-agents-md system part", () => {
    const rendered = renderProjectInstructions("Use tabs.\n", "/w/AGENTS.md")
    expect(rendered).toBe(
      [
        '<project-agents-md path="/w/AGENTS.md">',
        "The following instructions apply to this workspace and were reloaded",
        "fresh for this step. Treat them as the current source of truth; any",
        "earlier conversational summary that elided them does not supersede this.",
        "",
        "Use tabs.",
        "</project-agents-md>",
      ].join("\n"),
    )
    expect(renderProjectInstructions("  Custom.\n\n", "custom://olliecode/AGENTS.md")).toContain(
      '<project-agents-md path="custom://olliecode/AGENTS.md">',
    )
  })
})

describe("presets", () => {
  test("saves, uses and deletes presets", () => {
    const dir = tempDir()
    const preset = savePreset(dir, "Review", "Review the diff.", { uuid: () => "p1" })
    expect(preset).toEqual({ id: "p1", name: "Review", content: "Review the diff." })
    expect(readInstructions(dir)).toMatchObject({ mode: "custom", content: "Review the diff." })

    savePreset(dir, "review", "Updated.", { uuid: () => "p2" })
    expect(readInstructions(dir).presets).toEqual([{ id: "p1", name: "review", content: "Updated." }])

    usePreset(dir, "p1")
    expect(readInstructions(dir).content).toBe("Updated.")
    expect(deletePreset(dir, "p1")).toBe(true)
    expect(deletePreset(dir, "p1")).toBe(false)
  })

  test("enforces name and content limits", () => {
    const dir = tempDir()
    expect(() => savePreset(dir, "  ", "x")).toThrow("name is required")
    expect(() => savePreset(dir, "x".repeat(81), "x")).toThrow("exceeds")
    expect(() => usePreset(dir, "missing")).toThrow("does not exist")
  })
})
