import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// Jailbreak prompts live as plain Markdown files: <base>/jail/<name>.md, one prompt per file,
// named after the prompt. The on/off switch and which prompt is active live in a tiny state file
// (arcode-auto-jb.json) so the prompt bodies stay pure .md. Every operation takes the base config
// directory so tests can isolate to a temporary directory. Keep this schema in sync with
// packages/core/src/config/plugin/instruction.ts, which reads the active prompt's content.
export const AUTO_JB_DIR = "jail"
export const AUTO_JB_STATE_FILE = "arcode-auto-jb.json"
export const MAX_AUTO_JB_CHARS = 1_000_000
export const MAX_PROMPT_NAME = 80

/** `active` is a prompt name (the .md basename without extension), or "" when nothing is picked. */
export type AutoJbState = { enabled: boolean; active: string }

export function configDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR
  const xdg = process.env.XDG_CONFIG_HOME
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), ".config")
  return path.join(base, "opencode")
}

export function jailDir(base: string) {
  return path.join(base, AUTO_JB_DIR)
}

export function stateFile(base: string) {
  return path.join(base, AUTO_JB_STATE_FILE)
}

export function promptPath(base: string, name: string) {
  return path.join(jailDir(base), `${name}.md`)
}

/** A prompt name is one safe path segment: the .md basename, stripped of any extension or separators. */
export function normalizePromptName(raw: string) {
  return raw
    .trim()
    .replace(/\.md$/i, "")
    .replace(/[\\/\u0000]/g, "")
    .slice(0, MAX_PROMPT_NAME)
}

export function listPrompts(base: string): string[] {
  try {
    return fs
      .readdirSync(jailDir(base))
      .filter((entry) => entry.toLowerCase().endsWith(".md"))
      .map((entry) => entry.slice(0, -".md".length))
      .filter((name) => name.length > 0)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

export function promptExists(base: string, name: string) {
  try {
    return fs.statSync(promptPath(base, name)).isFile()
  } catch {
    return false
  }
}

export function readPrompt(base: string, name: string): string {
  try {
    return fs.readFileSync(promptPath(base, name), "utf8")
  } catch {
    return ""
  }
}

export function writePrompt(base: string, name: string, content: string) {
  const clean = normalizePromptName(name)
  if (!clean) throw new Error("Prompt name is empty")
  if (content.length > MAX_AUTO_JB_CHARS)
    throw new Error(`Keep prompts to ${formatCount(MAX_AUTO_JB_CHARS)} characters or fewer`)
  fs.mkdirSync(jailDir(base), { recursive: true })
  const target = promptPath(base, clean)
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    fs.writeFileSync(tmp, content, "utf8")
    fs.renameSync(tmp, target)
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw error
  }
}

export function deletePrompt(base: string, name: string) {
  try {
    fs.rmSync(promptPath(base, name), { force: true })
  } catch {}
}

function parseState(raw: unknown): AutoJbState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { enabled: false, active: "" }
  const record = raw as Record<string, unknown>
  return {
    enabled: record.enabled === true,
    active: typeof record.active === "string" ? normalizePromptName(record.active) : "",
  }
}

export function readState(base: string): AutoJbState {
  try {
    return parseState(JSON.parse(fs.readFileSync(stateFile(base), "utf8")))
  } catch {
    return { enabled: false, active: "" }
  }
}

export function writeState(base: string, state: AutoJbState): AutoJbState {
  const payload: AutoJbState = { enabled: state.enabled === true, active: normalizePromptName(state.active) }
  fs.mkdirSync(base, { recursive: true })
  const file = stateFile(base)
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

export function autoJbStatesEqual(a: AutoJbState, b: AutoJbState) {
  return a.enabled === b.enabled && a.active === b.active
}

/** The prompt that is actually applied right now: the active one's file content, when enabled. */
export function readEffective(base: string) {
  const state = readState(base)
  return { enabled: state.enabled, active: state.active, content: state.active ? readPrompt(base, state.active) : "" }
}

export function errorText(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

export function formatCount(value: number) {
  return new Intl.NumberFormat("en-US").format(value)
}