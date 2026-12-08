import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { MAX_KEEP, backupName, backupsDir, listBackups, pruneBackups, snapshotDatabase } from "./backup"

function tempDir(prefix = "olliecode-backup-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function seedDatabase(file: string, rows: number): void {
  const db = new Database(file)
  db.run("CREATE TABLE sessions (id INTEGER PRIMARY KEY, title TEXT)")
  const insert = db.prepare("INSERT INTO sessions (title) VALUES (?)")
  for (let index = 0; index < rows; index++) insert.run(`session ${index}`)
  db.close()
}

function countRows(file: string): number {
  const db = new Database(file, { readonly: true })
  const row = db.query("SELECT COUNT(*) AS count FROM sessions").get() as { count: number }
  db.close()
  return row.count
}

describe("snapshotDatabase", () => {
  test("writes a self-contained copy of a live database", () => {
    const dir = tempDir()
    const database = path.join(dir, "opencode.db")
    seedDatabase(database, 3)

    const snapshot = snapshotDatabase({ database, dir: backupsDir(dir) })

    expect(path.basename(snapshot.path)).toBe(path.basename(snapshot.name))
    expect(snapshot.bytes).toBeGreaterThan(0)
    expect(countRows(snapshot.path)).toBe(3)
    // The snapshot has no WAL sidecar to depend on.
    expect(fs.existsSync(`${snapshot.path}-wal`)).toBe(false)
    expect(fs.statSync(snapshot.path).mode & 0o777).toBe(0o600)
  })

  test("never overwrites an existing snapshot from the same timestamp", () => {
    const dir = tempDir()
    const database = path.join(dir, "opencode.db")
    seedDatabase(database, 1)
    const now = new Date("2026-12-08T08:00:00.000Z")

    const first = snapshotDatabase({ database, dir: backupsDir(dir), now })
    const second = snapshotDatabase({ database, dir: backupsDir(dir), now })

    expect(first.name).toBe("sessions-2026-12-08T08-00-00-000Z.db")
    expect(second.name).toBe("sessions-2026-12-08T08-00-00-000Z-2.db")
    expect(second.path).not.toBe(first.path)
    expect(countRows(second.path)).toBe(1)
  })

  test("escapes single quotes in the target directory", () => {
    const dir = tempDir("olliecode-backup-'quoted-")
    const database = path.join(dir, "opencode.db")
    seedDatabase(database, 2)

    const snapshot = snapshotDatabase({ database, dir: backupsDir(dir) })

    expect(countRows(snapshot.path)).toBe(2)
  })

  test("refuses a missing source instead of creating an empty database", () => {
    const dir = tempDir()
    expect(() => snapshotDatabase({ database: path.join(dir, "missing.db"), dir: backupsDir(dir) })).toThrow(
      "database does not exist",
    )
    expect(fs.existsSync(path.join(dir, "missing.db"))).toBe(false)
  })
})

describe("listing and pruning", () => {
  test("lists newest first and keeps the requested number", () => {
    const dir = tempDir()
    const database = path.join(dir, "opencode.db")
    seedDatabase(database, 1)
    const target = backupsDir(dir)
    for (const stamp of ["2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z", "2026-12-02T00:00:00.000Z"]) {
      snapshotDatabase({ database, dir: target, now: new Date(stamp) })
    }

    expect(listBackups(target).map((entry) => entry.name)).toEqual([
      "sessions-2026-12-03T00-00-00-000Z.db",
      "sessions-2026-12-02T00-00-00-000Z.db",
      "sessions-2026-12-01T00-00-00-000Z.db",
    ])

    const removed = pruneBackups(target, 1)
    expect(removed).toEqual(["sessions-2026-12-02T00-00-00-000Z.db", "sessions-2026-12-01T00-00-00-000Z.db"])
    expect(listBackups(target).map((entry) => entry.name)).toEqual(["sessions-2026-12-03T00-00-00-000Z.db"])
  })

  test("handles a missing directory and rejects invalid counts", () => {
    const dir = tempDir()
    expect(listBackups(path.join(dir, "nothing"))).toEqual([])
    expect(pruneBackups(path.join(dir, "nothing"), 2)).toEqual([])
    expect(() => pruneBackups(dir, -1)).toThrow("non-negative integer")
    expect(() => pruneBackups(dir, 1.5)).toThrow("non-negative integer")
    expect(MAX_KEEP).toBeGreaterThan(0)
  })

  test("does not touch files that are not snapshots", () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, "keep-me.txt"), "x")
    snapshotDatabase({ database: (() => {
      const file = path.join(dir, "opencode.db")
      seedDatabase(file, 1)
      return file
    })(), dir })
    pruneBackups(dir, 0)
    expect(fs.existsSync(path.join(dir, "keep-me.txt"))).toBe(true)
  })
})

describe("backupName", () => {
  test("uses a filesystem-safe UTC timestamp", () => {
    expect(backupName(new Date("2026-12-08T08:09:10.011Z"))).toBe("sessions-2026-12-08T08-09-10-011Z.db")
  })
})
