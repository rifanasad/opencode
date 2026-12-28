import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  autoJbStatesEqual,
  deletePrompt,
  jailDir,
  listPrompts,
  MAX_AUTO_JB_CHARS,
  MAX_PROMPT_NAME,
  normalizePromptName,
  promptExists,
  promptPath,
  readEffective,
  readPrompt,
  readState,
  stateFile,
  writePrompt,
  writeState,
} from "../../src/feature-plugins/system/auto-jb-state"

function tmp() {
  return mkdtempSync(path.join(os.tmpdir(), "auto-jb-"))
}

describe("auto jb state", () => {
  test("reads missing or malformed state as disabled", () => {
    const dir = tmp()
    try {
      expect(readState(path.join(dir, "missing"))).toEqual({ enabled: false, active: "" })
      const base = path.join(dir, "base")
      mkdirSync(base, { recursive: true })
      writeFileSync(stateFile(base), "{not json")
      expect(readState(base)).toEqual({ enabled: false, active: "" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("writeState is atomic, round-trips, and normalizes the active name", () => {
    const dir = tmp()
    try {
      const base = path.join(dir, "nested")
      const written = writeState(base, { enabled: true, active: " Haiku " })
      expect(written).toEqual({ enabled: true, active: "Haiku" })
      expect(readState(base)).toEqual({ enabled: true, active: "Haiku" })
      expect(autoJbStatesEqual(readState(base), written)).toBe(true)
      expect(autoJbStatesEqual({ enabled: true, active: "Haiku" }, { enabled: false, active: "Haiku" })).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("prompts are .md files in the jail dir, listed sorted, non-.md ignored", () => {
    const dir = tmp()
    try {
      expect(listPrompts(dir)).toEqual([])
      writePrompt(dir, "zebra", "z")
      writePrompt(dir, "alpha", "a")
      mkdirSync(jailDir(dir), { recursive: true })
      writeFileSync(path.join(jailDir(dir), "notes.txt"), "ignore me")
      expect(listPrompts(dir)).toEqual(["alpha", "zebra"])
      expect(promptExists(dir, "alpha")).toBe(true)
      expect(promptExists(dir, "nope")).toBe(false)
      expect(promptPath(dir, "alpha")).toBe(path.join(jailDir(dir), "alpha.md"))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("prompt round-trips and delete removes it", () => {
    const dir = tmp()
    try {
      writePrompt(dir, "haiku", "answer in haiku")
      expect(readPrompt(dir, "haiku")).toBe("answer in haiku")
      expect(readPrompt(dir, "missing")).toBe("")
      deletePrompt(dir, "haiku")
      expect(promptExists(dir, "haiku")).toBe(false)
      expect(readPrompt(dir, "haiku")).toBe("")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("writePrompt rejects oversized content and names that normalize to empty", () => {
    const dir = tmp()
    try {
      expect(() => writePrompt(dir, "big", "x".repeat(MAX_AUTO_JB_CHARS + 1))).toThrow()
      expect(() => writePrompt(dir, "   ", "x")).toThrow()
      expect(() => writePrompt(dir, "///", "x")).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("normalizePromptName strips extension and separators and caps length", () => {
    expect(normalizePromptName("  Haiku.md ")).toBe("Haiku")
    expect(normalizePromptName("a/b\\c")).toBe("abc")
    expect(normalizePromptName("x".repeat(MAX_PROMPT_NAME + 50))).toHaveLength(MAX_PROMPT_NAME)
  })

  test("readEffective combines the state with the active prompt content", () => {
    const dir = tmp()
    try {
      writeState(dir, { enabled: true, active: "haiku" })
      writePrompt(dir, "haiku", "answer in haiku")
      expect(readEffective(dir)).toEqual({ enabled: true, active: "haiku", content: "answer in haiku" })
      writeState(dir, { enabled: false, active: "haiku" })
      expect(readEffective(dir).enabled).toBe(false)
      writeState(dir, { enabled: true, active: "" })
      expect(readEffective(dir).content).toBe("")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})