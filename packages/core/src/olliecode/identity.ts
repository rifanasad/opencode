/**
 * Persistent local installation identity.
 *
 * Only an opaque installation id and its creation time are stored. No hardware
 * identifiers, serial numbers, account names or provider credentials are
 * collected. Session, project and provider-auth identities remain owned by the
 * rest of the application and are never derived from this value.
 */

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export interface IdentityRecord {
  version: 1
  installId: string
  createdAt: string
}

export interface IdentityOptions {
  dir: string
  now?: () => Date
  uuid?: () => string
}

const FILE = "identity.json"
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function identityPath(dir: string): string {
  return path.join(dir, FILE)
}

export function readIdentity(dir: string): IdentityRecord | undefined {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(identityPath(dir), "utf8"))
    return isRecord(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

/** Loads the installation identity, creating it atomically on first use. */
export function loadIdentity(options: IdentityOptions): IdentityRecord {
  const existing = readIdentity(options.dir)
  if (existing) return existing
  recoverCorrupt(options.dir)
  return writeIdentity(options)
}

/** Replaces the installation identity. Callers must treat the old id as gone. */
export function resetIdentity(options: IdentityOptions): IdentityRecord {
  recoverCorrupt(options.dir)
  return writeIdentity(options)
}

function writeIdentity(options: IdentityOptions): IdentityRecord {
  const record: IdentityRecord = {
    version: 1,
    installId: (options.uuid ?? randomUUID)(),
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
  }
  writeAtomic(identityPath(options.dir), record)
  return record
}

function recoverCorrupt(dir: string): void {
  const file = identityPath(dir)
  if (!fs.existsSync(file)) return
  const backup = `${file}.corrupt-${Date.now()}`
  try {
    fs.renameSync(file, backup)
  } catch {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      // The write below will report the real problem.
    }
  }
}

function writeAtomic(file: string, record: IdentityRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
}

function isRecord(value: unknown): value is IdentityRecord {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.version === 1 &&
    typeof record.installId === "string" &&
    UUID_V4.test(record.installId) &&
    typeof record.createdAt === "string" &&
    Number.isFinite(Date.parse(record.createdAt))
  )
}
