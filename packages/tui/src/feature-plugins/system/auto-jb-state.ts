import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Auto JB state lives in the same file the core instruction plugin reads. Keep
// this schema in sync with packages/core/src/config/plugin/instruction.ts and
// packages/core/src/session/instruction-state.ts.
export const AUTO_JB_FILENAME = "arcode-auto-jb.json"
export const MAX_AUTO_JB_CHARS = 1_000_000
export const MAX_AUTO_JB_PRESETS = 25
export const MAX_PRESET_NAME = 80

export type AutoJbPreset = { id: string; name: string; content: string }
export type AutoJbState = { enabled: boolean; content: string; presets: AutoJbPreset[] }

export function configDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR
  const xdg = process.env.XDG_CONFIG_HOME
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".config")
  return path.join(base, "opencode")
}

export function autoJbFile() {
  return path.join(configDir(), AUTO_JB_FILENAME)
}

export function newPresetId() {
  try {
    return randomUUID()
  } catch {
    return `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

export function normalizePresets(raw: unknown): AutoJbPreset[] {
  if (!Array.isArray(raw)) return []
  const out: AutoJbPreset[] = []
  const used = new Set<string>()
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const name = typeof record.name === "string" ? record.name.trim().slice(0, MAX_PRESET_NAME) : ""
    const content = typeof record.content === "string" ? record.content : ""
    if (!name || content.trim().length === 0 || content.length > MAX_AUTO_JB_CHARS) continue
    const rawId = typeof record.id === "string" && record.id ? record.id : undefined
    const id = rawId && !used.has(rawId) ? rawId : newPresetId()
    used.add(id)
    out.push({ id, name, content })
  }
  return out.slice(-MAX_AUTO_JB_PRESETS)
}

function parseAutoJbState(raw: unknown): AutoJbState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { enabled: false, content: "", presets: [] }
  const record = raw as Record<string, unknown>
  return {
    enabled: record.enabled === true,
    content: typeof record.content === "string" ? record.content : "",
    presets: normalizePresets(record.presets),
  }
}

export function readAutoJbFileAt(file: string): AutoJbState {
  try {
    return parseAutoJbState(JSON.parse(fs.readFileSync(file, "utf8")))
  } catch {
    return { enabled: false, content: "", presets: [] }
  }
}

export function readAutoJbFile() {
  return readAutoJbFileAt(autoJbFile())
}

export function writeAutoJbFileAt(file: string, state: AutoJbState): AutoJbState {
  const payload: AutoJbState = {
    enabled: state.enabled === true,
    content: state.content,
    presets: normalizePresets(state.presets),
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8")
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw error
  }
  return payload
}

export function writeAutoJbFile(state: AutoJbState) {
  return writeAutoJbFileAt(autoJbFile(), state)
}

export function autoJbStatesEqual(a: AutoJbState, b: AutoJbState) {
  if (a.enabled !== b.enabled || a.content !== b.content) return false
  if (a.presets.length !== b.presets.length) return false
  return a.presets.every((preset, index) => {
    const other = b.presets[index]
    return other !== undefined && preset.id === other.id && preset.name === other.name && preset.content === other.content
  })
}

/** Resolves which picker option matches the current editor text. */
export function selectionFor(content: string, presets: readonly AutoJbPreset[], preferred?: string) {
  if (content.length === 0) return "default"
  const match = presets.find((preset) => preset.content === content)
  if (preferred && presets.some((preset) => preset.id === preferred && preset.content === content)) return preferred
  return match?.id ?? "custom"
}

export type PresetSaveResult =
  | { ok: true; presets: AutoJbPreset[]; preset: AutoJbPreset; replaced: boolean }
  | { ok: false; error: "empty-name" | "empty-content" | "limit" }

export function planPresetSave(
  presets: readonly AutoJbPreset[],
  rawName: string,
  content: string,
): PresetSaveResult {
  const name = rawName.trim().slice(0, MAX_PRESET_NAME)
  if (!name) return { ok: false, error: "empty-name" }
  if (!content.trim()) return { ok: false, error: "empty-content" }
  if (content.length > MAX_AUTO_JB_CHARS) return { ok: false, error: "limit" }
  const existing = presets.find((preset) => preset.name.toLowerCase() === name.toLowerCase())
  if (!existing && presets.length >= MAX_AUTO_JB_PRESETS) return { ok: false, error: "limit" }
  const preset: AutoJbPreset = { id: existing?.id ?? newPresetId(), name, content }
  const next = existing
    ? presets.map((entry) => (entry.id === existing.id ? preset : entry))
    : [...presets, preset]
  return { ok: true, presets: next, preset, replaced: existing !== undefined }
}

export function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function formatCount(value: number) {
  return new Intl.NumberFormat("en-US").format(value)
}
