export * as SessionActiveDirectoryStore from "./active-directory-store.js"

import { eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { SessionSchema } from "./schema.js"
import { SessionTable } from "./sql.js"

// Experimental storage inside session_v2.metadata so this stays internal with zero DB migration.
// Stripped from public Session.Info.metadata and preserved across MetadataUpdated and Session.create inheritance.
const metadataKey = "$opencode_experimental_active_directory"
const decodeDir = Schema.decodeUnknownOption(Schema.String)

export function readStored(metadata: SessionSchema.Metadata | null | undefined): {
  readonly activeDirectory: string | undefined
  readonly metadata: SessionSchema.Metadata | undefined
} {
  if (!metadata) return { activeDirectory: undefined, metadata: undefined }
  if (!Object.hasOwn(metadata, metadataKey)) return { activeDirectory: undefined, metadata }
  const activeDirectory = Option.getOrUndefined(decodeDir(metadata[metadataKey]))
  const rest = Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== metadataKey))
  return { activeDirectory, metadata: Object.keys(rest).length > 0 ? rest : undefined }
}

export function writeStored(
  metadata: SessionSchema.Metadata | null | undefined,
  activeDirectory: string | undefined,
): SessionSchema.Metadata | null {
  if (!activeDirectory && (!metadata || !Object.hasOwn(metadata, metadataKey))) return metadata ?? null
  const clean = Object.fromEntries(Object.entries(metadata ?? {}).filter(([key]) => key !== metadataKey))
  const next = activeDirectory ? { ...clean, [metadataKey]: activeDirectory } : clean
  return Object.keys(next).length > 0 ? next : null
}

export const read = Effect.fn("SessionActiveDirectory.read")(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  const row = yield* db
    .select({ metadata: SessionTable.metadata })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  return readStored(row?.metadata).activeDirectory
})

export const write = Effect.fn("SessionActiveDirectory.write")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  activeDirectory: string | undefined,
) {
  const row = yield* db
    .select({ metadata: SessionTable.metadata })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const existing = readStored(row.metadata)
  if (existing.activeDirectory === activeDirectory) return
  yield* db
    .update(SessionTable)
    .set({ metadata: writeStored(row.metadata, activeDirectory) })
    .where(eq(SessionTable.id, sessionID))
    .run()
    .pipe(Effect.orDie)
})