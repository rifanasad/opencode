export * as DeepWork from "./deepwork.js"

import { FSUtil } from "@opencode/util/fs-util"
import { Clock, Effect } from "effect"
import path from "path"
import KICKOFF from "./deepwork-kickoff.txt"
import PROGRESS_TEMPLATE from "./deepwork-progress.txt"
import RESUME from "./deepwork-resume.txt"
import REVIEW from "./deepwork-review.txt"

const RUNS = path.join(".deepwork", "runs")
const PROGRESS = "PROGRESS.md"

export type Status = "active" | "blocked" | "completed"

export interface Run {
  readonly id: string
  readonly status: Status
  readonly objective: string
  readonly started: string
  readonly updated: string
  readonly directory: string
  readonly progress: string
  readonly content: string
}

export const root = (project: string) => path.join(project, RUNS)

// Newest first by the file's Updated timestamp, falling back to the ID prefix, which starts with the start time.
export const list = Effect.fn("DeepWork.list")(function* (fs: FSUtil.Interface, project: string) {
  const directory = root(project)
  const entries = yield* fs.existsSafe(directory).pipe(
    Effect.flatMap((exists) => (exists ? fs.readDirectory(directory) : Effect.succeed([] as Array<string>))),
    Effect.orElseSucceed(() => [] as Array<string>),
  )
  const runs: Array<Run> = []
  for (const entry of entries) {
    const progress = path.join(directory, entry, PROGRESS)
    if (!(yield* fs.existsSafe(progress))) continue
    const content = yield* fs.readFileStringSafe(progress).pipe(Effect.orElseSucceed(() => undefined))
    if (content === undefined) continue
    runs.push(parse(entry, progress, content))
  }
  return runs.toSorted((a, b) => b.updated.localeCompare(a.updated) || b.id.localeCompare(a.id))
})

export const active = (runs: ReadonlyArray<Run>) => runs.find((run) => run.status === "active")

export const create = Effect.fn("DeepWork.create")(function* (fs: FSUtil.Interface, project: string, objective: string) {
  const now = yield* Clock.currentTimeMillis
  const date = new Date(now)
  const stamp = timestamp(date)
  const slug = slugify(objective)
  const directory = root(project)
  let id = `${stamp}-${slug}`
  for (let suffix = 2; yield* fs.existsSafe(path.join(directory, id)); suffix++) id = `${stamp}-${slug}-${suffix}`
  const runDirectory = path.join(directory, id)
  const progress = path.join(runDirectory, PROGRESS)
  const started = date.toISOString()
  const run: Run = {
    id,
    status: "active",
    objective: singleLine(objective),
    started,
    updated: started,
    directory: runDirectory,
    progress,
    content: "",
  }
  const content = render(PROGRESS_TEMPLATE, {
    title: truncate(run.objective, 100),
    runId: id,
    objective: run.objective,
    started,
  })
  yield* fs.ensureDir(runDirectory)
  yield* write(fs, progress, content)
  return { ...run, content }
})

export const kickoff = (run: Run) =>
  render(KICKOFF, {
    runId: run.id,
    progress: run.progress,
    objective: escape(run.objective),
  })

export const resume = (run: Run) =>
  render(RESUME, {
    runId: run.id,
    progress: run.progress,
    content: escape(run.content),
  })

export const review = (run: Run) =>
  render(REVIEW, {
    runId: run.id,
    progress: run.progress,
    content: escape(run.content),
  })

export function describe(project: string, runs: ReadonlyArray<Run>) {
  if (runs.length === 0) return `No DeepWork runs found in ${root(project)}.`
  const lines = [`DeepWork runs in ${project} (${runs.length}):`]
  for (const run of runs.slice(0, 10)) {
    const updated = run.updated ? ` · updated ${run.updated}` : ""
    lines.push(`- ${run.id} · ${run.status} · ${truncate(singleLine(run.objective || "no objective"), 80)}${updated}`)
  }
  if (runs.length > 10) lines.push(`- … ${runs.length - 10} more`)
  return lines.join("\n")
}

function parse(directory: string, progress: string, content: string): Run {
  const field = (label: string) =>
    new RegExp(`^-\\s*${label}\\s*:\\s*(.*)$`, "mi")
      .exec(content)?.[1]
      ?.trim() ?? ""
  const rawStatus = field("Status").toLowerCase()
  const status: Status = rawStatus.startsWith("completed")
    ? "completed"
    : rawStatus.startsWith("blocked")
      ? "blocked"
      : "active"
  return {
    id: field("Run ID") || directory,
    status,
    objective: field("Objective"),
    started: field("Started"),
    updated: field("Updated") || field("Started"),
    directory,
    progress,
    content,
  }
}

function write(fs: FSUtil.Interface, file: string, content: string) {
  const temporary = `${file}.tmp`
  return fs.writeFileString(temporary, content).pipe(
    Effect.andThen(fs.rename(temporary, file)),
    Effect.ensuring(fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  )
}

function timestamp(date: Date) {
  const iso = date.toISOString()
  return `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}`
}

function slugify(text: string) {
  const slug = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "")
  return slug || "run"
}

function singleLine(text: string) {
  return text.replace(/\s+/g, " ").trim()
}

function truncate(text: string, length: number) {
  return text.length > length ? `${text.slice(0, length - 1)}…` : text
}

function render(template: string, values: Record<string, string>) {
  return template.replace(/\$\{(\w+)\}/g, (match, key: string) => values[key] ?? match)
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
