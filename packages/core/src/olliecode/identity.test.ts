import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { identityPath, loadIdentity, readIdentity, resetIdentity } from "./identity"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "olliecode-identity-"))
}

const fixed = {
  now: () => new Date("2026-01-02T03:04:05.000Z"),
  uuid: () => "11111111-1111-4111-8111-111111111111",
}

describe("installation identity", () => {
  test("creates a stable identity on first use", () => {
    const dir = tempDir()
    const first = loadIdentity({ dir, ...fixed })
    expect(first.installId).toBe("11111111-1111-4111-8111-111111111111")
    expect(first.createdAt).toBe("2026-01-02T03:04:05.000Z")

    const second = loadIdentity({ dir, now: fixed.now, uuid: () => "22222222-2222-4222-8222-222222222222" })
    expect(second).toEqual(first)
    expect(readIdentity(dir)).toEqual(first)
  })

  test("writes the file with owner-only permissions", () => {
    const dir = tempDir()
    loadIdentity({ dir, ...fixed })
    const mode = fs.statSync(identityPath(dir)).mode & 0o777
    expect(mode).toBe(0o600)
  })

  test("recovers from a corrupted file without reusing it", () => {
    const dir = tempDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(identityPath(dir), "{ not json")
    const record = loadIdentity({ dir, ...fixed })
    expect(record.installId).toBe(fixed.uuid())
    expect(fs.readdirSync(dir).some((name) => name.startsWith("identity.json.corrupt-"))).toBe(true)
  })

  test("reset replaces the identity", () => {
    const dir = tempDir()
    const first = loadIdentity({ dir, ...fixed })
    const second = resetIdentity({
      dir,
      now: () => new Date("2026-02-03T00:00:00.000Z"),
      uuid: () => "33333333-3333-4333-8333-333333333333",
    })
    expect(second.installId).not.toBe(first.installId)
    expect(readIdentity(dir)).toEqual(second)
  })

  test("rejects a non-v4 or malformed id", () => {
    const dir = tempDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(identityPath(dir), JSON.stringify({ version: 1, installId: "nope", createdAt: new Date().toISOString() }))
    const record = loadIdentity({ dir, ...fixed })
    expect(record.installId).toBe(fixed.uuid())
  })
})
