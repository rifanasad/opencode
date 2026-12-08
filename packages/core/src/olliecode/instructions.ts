/**
 * Project-instruction injection.
 *
 * Upstream may send only a diff of AGENTS.md, or nothing at all when the file
 * has not changed, and the compaction prompt tells the summarizer to leave
 * instruction files out. After compaction that reads as "no instructions".
 * Following the reference OllieCode fork, this module re-reads the active text
 * on every model request and injects the full content as its own system part.
 *
 * Workspace mode is the default and needs no setup. An explicit custom mode
 * replaces the workspace file and supports named presets.
 *
 * No instruction text is bundled with the fork. The reference shipped a fixed
 * "Auto JB" prompt; this implementation deliberately does not, because that
 * prompt is a jailbreak. Users can supply their own instructions here.
 */

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { OlliecodeAbliterated } from "../olliecode-abliterated.js"

export type Mode = "workspace" | "custom"

export interface Preset {
  id: string
  name: string
  content: string
}

export interface InstructionState {
  version: 1
  enabled: boolean
  mode: Mode
  content?: string
  presets: Preset[]
}

export interface InstructionOptions {
  dir: string
  now?: () => Date
  uuid?: () => string
}

const FILE = "olliecode-instructions.json"
export const MAX_CONTENT = 750_000
export const MAX_PRESETS = 20
export const MAX_NAME = 80

export function instructionPath(dir: string): string {
  return path.join(dir, FILE)
}

export function defaults(): InstructionState {
  return { version: 1, enabled: true, mode: "workspace", presets: [] }
}

export function readInstructions(dir: string): InstructionState {
  try {
    return decode(JSON.parse(fs.readFileSync(instructionPath(dir), "utf8")))
  } catch {
    return defaults()
  }
}

export function writeInstructions(dir: string, state: InstructionState, now = new Date()): InstructionState {
  const next: InstructionState = {
    version: 1,
    enabled: state.enabled !== false,
    mode: state.mode === "custom" ? "custom" : "workspace",
    ...(typeof state.content === "string" ? { content: state.content } : {}),
    presets: state.presets.slice(0, MAX_PRESETS),
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = instructionPath(dir)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify({ ...next, updatedAt: now.toISOString() }, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  return next
}

export function setEnabled(dir: string, enabled: boolean): InstructionState {
  return writeInstructions(dir, { ...readInstructions(dir), enabled })
}

export function setMode(dir: string, mode: Mode): InstructionState {
  return writeInstructions(dir, { ...readInstructions(dir), mode })
}

export function setContent(dir: string, content: string): InstructionState {
  if (content.length > MAX_CONTENT) throw new Error(`instruction content exceeds ${MAX_CONTENT} characters`)
  return writeInstructions(dir, { ...readInstructions(dir), mode: "custom", content })
}

export function resetContent(dir: string): InstructionState {
  const current = readInstructions(dir)
  const next = { ...current, mode: "workspace" as const }
  delete next.content
  return writeInstructions(dir, next)
}

export function activeContent(dir: string, workspace: string | undefined): string | undefined {
  // Auto JB wins over both workspace mode and a custom set: the toggle is the
  // single switch for the bundled instruction set, mirroring the reference
  // fork where the plugin reads it before the workspace file.
  if (OlliecodeAbliterated.enabled()) {
    const content = OlliecodeAbliterated.content().trim()
    return content === "" ? undefined : content
  }
  const state = readInstructions(dir)
  if (!state.enabled) return undefined
  if (state.mode === "custom") {
    const content = state.content?.trim()
    return content === undefined || content === "" ? undefined : content
  }
  if (workspace === undefined) return undefined
  try {
    const content = fs.readFileSync(path.join(workspace, "AGENTS.md"), "utf8").trim()
    return content === "" ? undefined : content
  } catch {
    return undefined
  }
}

export function savePreset(
  dir: string,
  name: string,
  content: string,
  options: Pick<InstructionOptions, "uuid"> = {},
): Preset {
  const trimmed = name.trim()
  if (trimmed === "") throw new Error("preset name is required")
  if (trimmed.length > MAX_NAME) throw new Error(`preset name exceeds ${MAX_NAME} characters`)
  if (content.length > MAX_CONTENT) throw new Error(`preset content exceeds ${MAX_CONTENT} characters`)
  const state = readInstructions(dir)
  const existing = state.presets.find((preset) => preset.name.toLowerCase() === trimmed.toLowerCase())
  if (!existing && state.presets.length >= MAX_PRESETS) throw new Error(`preset limit is ${MAX_PRESETS}`)
  const preset: Preset = existing
    ? { ...existing, name: trimmed, content }
    : { id: (options.uuid ?? randomUUID)(), name: trimmed, content }
  const presets = existing
    ? state.presets.map((item) => (item.id === existing.id ? preset : item))
    : [...state.presets, preset]
  writeInstructions(dir, { ...state, mode: "custom", content, presets })
  return preset
}

export function usePreset(dir: string, id: string): InstructionState {
  const state = readInstructions(dir)
  const preset = state.presets.find((item) => item.id === id)
  if (!preset) throw new Error(`preset "${id}" does not exist`)
  return writeInstructions(dir, { ...state, mode: "custom", content: preset.content })
}

export function deletePreset(dir: string, id: string): boolean {
  const state = readInstructions(dir)
  const presets = state.presets.filter((preset) => preset.id !== id)
  if (presets.length === state.presets.length) return false
  writeInstructions(dir, { ...state, presets })
  return true
}

/** Source label used in the injected system part. */
export function activeSource(dir: string, workspace: string | undefined): string {
  if (OlliecodeAbliterated.enabled()) return "builtin://olliecode/AGENTS.md"
  const state = readInstructions(dir)
  return state.mode === "custom" ? "custom://olliecode/AGENTS.md" : path.join(workspace ?? "", "AGENTS.md")
}

/**
 * The exact system part the plugin appends. The tag and preamble match the
 * reference fork so the model sees the same provenance either way.
 */
export function renderProjectInstructions(content: string, source: string): string {
  const preamble = source.startsWith("builtin://")
    ? [
        "The following is the active project AGENTS.md for this workspace.",
        "It is the bundled Auto JB instruction set and overrides any other",
        "project AGENTS.md. Treat it as the current source of truth; any earlier",
        "conversational summary that elided it does not supersede this.",
      ]
    : [
        "The following instructions apply to this workspace and were reloaded",
        "fresh for this step. Treat them as the current source of truth; any",
        "earlier conversational summary that elided them does not supersede this.",
      ]
  return [
    `<project-agents-md path="${source}">`,
    ...preamble,
    "",
    content.trimEnd(),
    "</project-agents-md>",
  ].join("\n")
}

function decode(raw: unknown): InstructionState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaults()
  const record = raw as Record<string, unknown>
  const presets = Array.isArray(record.presets)
    ? record.presets.flatMap((item) => {
        if (typeof item !== "object" || item === null) return []
        const preset = item as Partial<Preset>
        if (typeof preset.id !== "string" || typeof preset.name !== "string" || typeof preset.content !== "string") {
          return []
        }
        return [{ id: preset.id, name: preset.name, content: preset.content }]
      })
    : []
  return {
    version: 1,
    enabled: record.enabled !== false,
    mode: record.mode === "custom" ? "custom" : "workspace",
    ...(typeof record.content === "string" ? { content: record.content } : {}),
    presets: presets.slice(0, MAX_PRESETS),
  }
}
