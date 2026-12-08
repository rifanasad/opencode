/**
 * Extra instruction files.
 *
 * The core already discovers AGENTS.md (and CLAUDE.md where configured). This
 * module only adds files the user explicitly listed, expands their paths, and
 * reports duplicate headings or identical paragraphs so the user can clean up
 * conflicting instructions instead of silently stacking them.
 */

import fs from "node:fs"
import path from "node:path"

export interface AgentsConfig {
  enabled?: boolean
  extraFiles?: readonly string[]
  reportConflicts?: boolean
}

export interface InstructionFile {
  path: string
  content: string
}

export interface Conflict {
  kind: "heading" | "content"
  value: string
  paths: string[]
}

export interface ResolveOptions {
  projectDir: string
  home: string
}

/** Expands `~`, makes relative paths project-relative, deduplicates and keeps configured order. */
export function resolveExtraFiles(config: AgentsConfig | undefined, options: ResolveOptions): string[] {
  if (!config?.enabled) return []
  const seen = new Set<string>()
  const files: string[] = []
  for (const entry of config.extraFiles ?? []) {
    const trimmed = entry.trim()
    if (trimmed === "") continue
    const expanded = trimmed.startsWith("~/")
      ? path.join(options.home, trimmed.slice(2))
      : path.isAbsolute(trimmed)
        ? trimmed
        : path.resolve(options.projectDir, trimmed)
    if (seen.has(expanded)) continue
    seen.add(expanded)
    files.push(expanded)
  }
  return files
}

export interface ReadResult {
  files: InstructionFile[]
  missing: string[]
}

export function readInstructionFiles(files: readonly string[], readFile: (file: string) => string = defaultRead): ReadResult {
  const found: InstructionFile[] = []
  const missing: string[] = []
  for (const file of files) {
    try {
      const content = readFile(file)
      if (content.trim() === "") continue
      found.push({ path: file, content })
    } catch {
      missing.push(file)
    }
  }
  return { files: found, missing }
}

function defaultRead(file: string): string {
  return fs.readFileSync(file, "utf8")
}

const MIN_PARAGRAPH = 40

/** Finds headings and paragraphs that appear in more than one file. */
export function detectConflicts(files: readonly InstructionFile[]): Conflict[] {
  const headings = new Map<string, Set<string>>()
  const paragraphs = new Map<string, Set<string>>()

  for (const file of files) {
    const lines = file.content.split(/\r?\n/)
    const buffer: string[] = []
    const flush = () => {
      const text = normalize(buffer.join(" "))
      buffer.length = 0
      if (text.length < MIN_PARAGRAPH) return
      add(paragraphs, text, file.path)
    }
    for (const line of lines) {
      const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
      if (heading) {
        flush()
        add(headings, normalize(heading[2]!), file.path)
        continue
      }
      if (line.trim() === "") {
        flush()
        continue
      }
      if (/^[-*+]\s+/.test(line) || /^\d+[.)]\s+/.test(line) || /^```/.test(line)) {
        flush()
        continue
      }
      buffer.push(line)
    }
    flush()
  }

  const conflicts: Conflict[] = []
  for (const [value, paths] of headings) {
    if (paths.size > 1) conflicts.push({ kind: "heading", value, paths: [...paths].sort() })
  }
  for (const [value, paths] of paragraphs) {
    if (paths.size > 1) conflicts.push({ kind: "content", value, paths: [...paths].sort() })
  }
  return conflicts.sort((a, b) => a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value))
}

function add(map: Map<string, Set<string>>, value: string, file: string): void {
  const set = map.get(value)
  if (set) set.add(file)
  else map.set(value, new Set([file]))
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

/** Renders extra files as one system-prompt section with source headings. */
export function renderExtraInstructions(files: readonly InstructionFile[]): string {
  if (files.length === 0) return ""
  const sections = files.map((file) => `## ${file.path}\n\n${file.content.trim()}`)
  return `# Additional instruction files\n\n${sections.join("\n\n")}`
}

export function formatConflicts(conflicts: readonly Conflict[]): string {
  if (conflicts.length === 0) return ""
  const lines = conflicts.map(
    (conflict) =>
      `- duplicate ${conflict.kind} "${conflict.value}" in ${conflict.paths.length} files: ${conflict.paths.join(", ")}`,
  )
  return `Instruction conflicts detected:\n${lines.join("\n")}`
}
