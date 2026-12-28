/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"

test("auto update policy restarts the TUI after a background install", async () => {
  await using app = await createAppFixture({
    config: { animations: false, update: "auto" },
    updater: {
      remote: false,
      subscribe: (notify) => {
        notify({ type: "installed", version: "2.0.0" })
        return () => {}
      },
      check: async () => undefined,
      apply: async () => {},
    },
  })
  expect(await app.task).toEqual({ restart: true })
})
