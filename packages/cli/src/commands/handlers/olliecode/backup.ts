import { Effect, Option } from "effect"
import { backupsDir, pruneBackups, snapshotDatabase } from "@opencode/core/olliecode/backup"
import { databasePath } from "../../../database-path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { loadSettings, printJson } from "./shared"

export default Runtime.handler(
  Commands.commands.olliecode.commands.backup,
  Effect.fn("cli.olliecode.backup")(function* (input) {
    const loaded = yield* loadSettings().pipe(
      Effect.catch((error: Error) =>
        Effect.sync(() => {
          process.stderr.write(`${error.message}\n`)
          process.exitCode = 1
          return undefined
        }),
      ),
    )
    if (!loaded) return

    const database = databasePath(loaded.global.data)
    if (database === ":memory:") {
      process.stderr.write("the session database is in memory; nothing to snapshot\n")
      process.exitCode = 1
      return
    }
    const dir = backupsDir(loaded.global.data)

    let snapshot
    try {
      snapshot = snapshotDatabase({ database, dir })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`cannot snapshot ${database}: ${message}\n`)
      process.exitCode = 1
      return
    }

    const pruned = Option.isSome(input.keep) ? pruneBackups(dir, input.keep.value) : []

    if (input.json) {
      printJson({ snapshot, pruned })
      return
    }
    process.stdout.write(`snapshot: ${snapshot.path}\n`)
    process.stdout.write(`bytes:    ${snapshot.bytes}\n`)
    if (pruned.length > 0) process.stdout.write(`pruned:   ${pruned.length}\n`)
  }),
)
