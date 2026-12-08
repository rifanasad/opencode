import { describe, expect, test } from "bun:test"
import path from "node:path"
import {
  detectConflicts,
  formatConflicts,
  readInstructionFiles,
  renderExtraInstructions,
  resolveExtraFiles,
  type InstructionFile,
} from "./agents"

const home = "/home/user"
const project = "/work/project"

describe("resolveExtraFiles", () => {
  test("returns nothing unless enabled", () => {
    expect(resolveExtraFiles(undefined, { home, projectDir: project })).toEqual([])
    expect(resolveExtraFiles({ enabled: false, extraFiles: ["AGENTS.md"] }, { home, projectDir: project })).toEqual([])
  })

  test("expands home, resolves relative paths and deduplicates", () => {
    const files = resolveExtraFiles(
      { enabled: true, extraFiles: ["docs/STYLE.md", "~/GLOBAL.md", "/abs/NOTES.md", "docs/STYLE.md", "  "] },
      { home, projectDir: project },
    )
    expect(files).toEqual([
      path.resolve(project, "docs/STYLE.md"),
      path.join(home, "GLOBAL.md"),
      "/abs/NOTES.md",
    ])
  })
})

describe("readInstructionFiles", () => {
  test("skips empty files and reports missing ones", () => {
    const contents: Record<string, string> = {
      "/a.md": "hello",
      "/empty.md": "   \n",
    }
    const result = readInstructionFiles(["/a.md", "/empty.md", "/missing.md"], (file) => {
      const content = contents[file]
      if (content === undefined) throw new Error("ENOENT")
      return content
    })
    expect(result.files).toEqual([{ path: "/a.md", content: "hello" }])
    expect(result.missing).toEqual(["/missing.md"])
  })
})

describe("detectConflicts", () => {
  const files: InstructionFile[] = [
    {
      path: "/a.md",
      content: "# Rules\n\nAlways run the tests before committing. Use the project formatter.",
    },
    {
      path: "/b.md",
      content: "# Rules\n\nAlways run the tests before committing. Use the project formatter.",
    },
    {
      path: "/c.md",
      content: "# Other\n\nAlways run the tests before committing. Use the project formatter.",
    },
  ]

  test("finds duplicate headings and paragraphs", () => {
    const conflicts = detectConflicts(files)
    expect(conflicts.find((conflict) => conflict.kind === "heading")?.value).toBe("Rules")
    const content = conflicts.find((conflict) => conflict.kind === "content")
    expect(content?.paths).toEqual(["/a.md", "/b.md", "/c.md"])
  })

  test("ignores short repeated lines and list items", () => {
    const conflicts = detectConflicts([
      { path: "/a.md", content: "- same item\n- same item" },
      { path: "/b.md", content: "- same item\n- same item" },
    ])
    expect(conflicts).toEqual([])
  })

  test("formats a readable report", () => {
    const report = formatConflicts(detectConflicts(files))
    expect(report).toContain("duplicate heading")
    expect(report).toContain("/a.md")
    expect(formatConflicts([])).toBe("")
  })
})

describe("renderExtraInstructions", () => {
  test("renders each file with its source path", () => {
    const text = renderExtraInstructions([{ path: "/a.md", content: " body " }])
    expect(text).toBe("# Additional instruction files\n\n## /a.md\n\nbody")
    expect(renderExtraInstructions([])).toBe("")
  })
})
