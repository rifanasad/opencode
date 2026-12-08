/**
 * Session-database snapshots.
 *
 * The reference OllieCode fork snapshots SQLite with `VACUUM INTO` before a
 * destructive reset, so a wipe cannot silently lose sessions. This module is
 * that primitive on its own: a live `opencode.db` (plus its WAL) becomes one
 * self-contained `.db` file that can be opened offline or copied back.
 *
 * Nothing here deletes the source database. Pruning only removes old snapshot
 * files under the backup directory.
 */

import { Database } from "bun:sqlite"
import fs from "node:fs"
import path from "node:path"

export const DIR_NAME = "session-backups"
export const MAX_KEEP = 100

export interface Snapshot {
  name: string
  path: string
  bytes: number
}

export interface BackupEntry extends Snapshot {
  modifiedAt: string
}

export function backupsDir(data: string): string {
  return path.join(data, DIR_NAME)
}

export function backupName(now: Date = new Date()): string {
  return `sessions-${now.toISOString().replace(/[:.]/g, "-")}.db`
}

/**
 * SQLite rejects bound parameters in `VACUUM INTO`, so the path is escaped as a
 * string literal. The directory is chosen by this module, never by the caller's
 * input.
 */
function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function uniqueTarget(dir: string, now: Date): string {
  const base = backupName(now)
  let candidate = path.join(dir, base)
  let index = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, base.replace(/\.db$/, `-${index}.db`))
    index++
  }
  return candidate
}

export function snapshotDatabase(options: { database: string; dir: string; now?: Date }): Snapshot {
  if (!fs.existsSync(options.database)) {
    throw new Error(`database does not exist: ${options.database}`)
  }
  fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(options.dir, 0o700)
  } catch {
    // Best effort on filesystems without POSIX modes.
  }

  const target = uniqueTarget(options.dir, options.now ?? new Date())
  const db = new Database(options.database)
  try {
    db.run("PRAGMA busy_timeout = 15000")
    db.run(`VACUUM INTO ${sqlLiteral(target)}`)
  } finally {
    db.close()
  }
  try {
    fs.chmodSync(target, 0o600)
  } catch {
    // Best effort.
  }

  const name = path.basename(target)
  return { name, path: target, bytes: fs.statSync(target).size }
}

export function listBackups(dir: string): BackupEntry[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  return names
    .filter((name) => name.startsWith("sessions-") && name.endsWith(".db"))
    .flatMap((name) => {
      const file = path.join(dir, name)
      try {
        const stat = fs.statSync(file)
        if (!stat.isFile()) return []
        return [{ name, path: file, bytes: stat.size, modifiedAt: stat.mtime.toISOString() }]
      } catch {
        return []
      }
    })
    .toSorted((left, right) => (left.name < right.name ? 1 : left.name > right.name ? -1 : 0))
}

/**
 * Keeps the newest `keep` snapshots and deletes the rest. Returns the removed
 * file names. Snapshot names sort chronologically because they carry an ISO
 * timestamp.
 */
export function pruneBackups(dir: string, keep: number): string[] {
  if (!Number.isInteger(keep) || keep < 0) throw new Error(`keep must be a non-negative integer, got ${keep}`)
  const entries = listBackups(dir)
  const limit = Math.min(keep, MAX_KEEP)
  if (entries.length <= limit) return []
  const removed = entries.slice(limit)
  for (const entry of removed) {
    try {
      fs.rmSync(entry.path, { force: true })
    } catch {
      // Keep pruning the rest; the next run retries.
    }
  }
  return removed.map((entry) => entry.name)
}
