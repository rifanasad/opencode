import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  autoJbStatesEqual,
  MAX_AUTO_JB_CHARS,
  MAX_AUTO_JB_PRESETS,
  normalizePresets,
  planPresetSave,
  readAutoJbFileAt,
  selectionFor,
  writeAutoJbFileAt,
  type AutoJbPreset,
  type AutoJbState,
} from "../../src/feature-plugins/system/auto-jb-state"

const preset = (id: string, name: string, content: string): AutoJbPreset => ({ id, name, content })

describe("auto jb state", () => {
  test("reads missing or malformed files as disabled", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "auto-jb-"))
    try {
      expect(readAutoJbFileAt(path.join(dir, "missing.json"))).toEqual({ enabled: false, content: "", presets: [] })
      const bad = path.join(dir, "bad.json")
      require("node:fs").writeFileSync(bad, "{not json")
      expect(readAutoJbFileAt(bad)).toEqual({ enabled: false, content: "", presets: [] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("write is atomic and round-trips through read", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "auto-jb-"))
    try {
      const file = path.join(dir, "nested", "arcode-auto-jb.json")
      const state: AutoJbState = {
        enabled: true,
        content: "answer in haiku",
        presets: [preset("p1", "Haiku", "answer in haiku")],
      }
      const written = writeAutoJbFileAt(file, state)
      expect(written).toEqual(state)
      expect(readAutoJbFileAt(file)).toEqual(state)
      expect(autoJbStatesEqual(readAutoJbFileAt(file), state)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("normalizes presets and caps name, size, count, and duplicate ids", () => {
    const raw = [
      { id: "dup", name: "  One  ", content: "first" },
      { id: "dup", name: "Two", content: "second" },
      { name: "No id", content: "third" },
      { id: "empty", name: "Empty", content: "   " },
      { id: "long", name: "x".repeat(200), content: "ok" },
      { id: "big", name: "Big", content: "x".repeat(MAX_AUTO_JB_CHARS + 1) },
    ]
    const presets = normalizePresets(raw)
    expect(presets.map((item) => item.name)).toEqual(["One", "Two", "No id", "x".repeat(80)])
    expect(presets[1]?.id).not.toBe("dup")
    expect(new Set(presets.map((item) => item.id)).size).toBe(presets.length)
  })

  test("keeps the newest presets when over the limit", () => {
    const raw = Array.from({ length: MAX_AUTO_JB_PRESETS + 5 }, (_, index) => ({
      id: `p${index}`,
      name: `Preset ${index}`,
      content: `content ${index}`,
    }))
    const presets = normalizePresets(raw)
    expect(presets).toHaveLength(MAX_AUTO_JB_PRESETS)
    expect(presets[0]?.name).toBe("Preset 5")
    expect(presets.at(-1)?.name).toBe(`Preset ${MAX_AUTO_JB_PRESETS + 4}`)
  })

  test("resolves selected preset from editor content", () => {
    const presets = [preset("a", "A", "alpha"), preset("b", "B", "beta"), preset("c", "C", "beta")]
    expect(selectionFor("", presets)).toBe("default")
    expect(selectionFor("alpha", presets)).toBe("a")
    expect(selectionFor("beta", presets)).toBe("b")
    expect(selectionFor("beta", presets, "c")).toBe("c")
    expect(selectionFor("draft", presets)).toBe("custom")
  })

  test("plans preset creation, overwrite by name, and limits", () => {
    const presets = [preset("a", "Alpha", "one")]
    const replaced = planPresetSave(presets, " alpha ", "two")
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) return
    expect(replaced.replaced).toBe(true)
    expect(replaced.presets).toHaveLength(1)
    expect(replaced.presets[0]).toMatchObject({ id: "a", name: "alpha", content: "two" })

    const added = planPresetSave(replaced.presets, "Beta", "three")
    expect(added.ok).toBe(true)
    if (added.ok) expect(added.presets).toHaveLength(2)

    expect(planPresetSave(presets, "  ", "x")).toEqual({ ok: false, error: "empty-name" })
    expect(planPresetSave(presets, "Name", "  ")).toEqual({ ok: false, error: "empty-content" })
    expect(planPresetSave(presets, "Name", "x".repeat(MAX_AUTO_JB_CHARS + 1))).toEqual({ ok: false, error: "limit" })

    const full = Array.from({ length: MAX_AUTO_JB_PRESETS }, (_, index) =>
      preset(`p${index}`, `Name ${index}`, `body ${index}`),
    )
    expect(planPresetSave(full, "New", "body").ok).toBe(false)
    expect(planPresetSave(full, "name 0", "updated").ok).toBe(true)
  })
})
