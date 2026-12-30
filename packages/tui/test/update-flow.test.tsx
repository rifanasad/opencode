/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json, worktree } from "./fixture/tui-client"

const location = { directory, project: { id: "proj_test", directory: worktree, canonical: worktree } }

test("auto update policy installs an available version and waits for Restart or Later", async () => {
  const applied = Promise.withResolvers<void>()
  let installing: string | undefined
  let applyCount = 0
  await using app = await createAppFixture({
    config: { animations: false, update: "auto" },
    updater: {
      remote: false,
      subscribe: (notify) => {
        notify({ type: "available", version: "2.0.0" })
        return () => {}
      },
      check: async () => undefined,
      apply: async (version) => {
        applyCount++
        installing = version
        await applied.promise
      },
    },
  })
  let exited = false
  void app.task.then(() => {
    exited = true
  })

  await app.ready
  await app.waitFor(() => installing === "2.0.0")
  await app.renderOnce()
  expect(exited).toBe(false)
  applied.resolve()
  await app.waitForFrame(
    (frame) => frame.includes("Update installed") && frame.includes("Restart") && frame.includes("Later"),
  )
  expect(applyCount).toBe(1)
  await app.renderOnce()
  expect(exited).toBe(false)

  app.mockInput.pressEnter()
  expect(await app.task).toEqual({ restart: true })
})

test("installed updates on open wait for Later or Restart instead of closing the TUI", async () => {
  await using app = await createAppFixture({
    config: { animations: false, update: "auto", keybinds: { "opencode.update": "f6" } },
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
  let exited = false
  void app.task.then(() => {
    exited = true
  })

  await app.ready
  await app.waitForFrame(
    (frame) => frame.includes("Update installed") && frame.includes("Restart") && frame.includes("Later"),
  )
  await app.renderOnce()
  expect(exited).toBe(false)

  // Restart is focused by default; move to Later and keep working.
  app.mockInput.pressArrow("left")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !frame.includes("Update installed") && !frame.includes("to restart with"))
  await app.renderOnce()
  expect(exited).toBe(false)

  app.mockInput.pressKey("F6")
  await app.waitForFrame(
    (frame) => frame.includes("Update installed") && frame.includes("Restart") && frame.includes("Later"),
  )
  await app.renderOnce()
  expect(exited).toBe(false)

  app.mockInput.pressEnter()
  expect(await app.task).toEqual({ restart: true })
})

test("manual install dialog can be dismissed while the install continues in the background", async () => {
  const applying = Promise.withResolvers<void>()
  let applyVersion: string | undefined
  await using app = await createAppFixture({
    config: { animations: false, update: "notify", keybinds: { "opencode.update": "f6" } },
    updater: {
      remote: false,
      subscribe: () => () => {},
      check: async () => ({ type: "available", version: "2.0.0" }),
      apply: async (version) => {
        applyVersion = version
        await applying.promise
      },
    },
  })
  let exited = false
  void app.task.then(() => {
    exited = true
  })

  await app.ready
  await app.waitForFrame((frame) => frame.includes("Ask anything"))
  app.mockInput.pressKey("F6")
  await app.waitForFrame(
    (frame) => frame.includes("Update available") && frame.includes("Update") && frame.includes("Skip"),
  )
  app.mockInput.pressEnter()
  await app.waitFor(() => applyVersion === "2.0.0")
  const installing = await app.waitForFrame((frame) => frame.includes("Installing OpenCode 2.0.0"))
  expect(installing).toContain("esc")

  app.mockInput.pressEscape()
  await app.waitForFrame(
    (frame) => !frame.includes("Installing OpenCode 2.0.0") && !frame.includes("Updating OpenCode"),
  )
  await app.renderOnce()
  expect(exited).toBe(false)

  applying.resolve()
  await app.waitForFrame(
    (frame) => frame.includes("Update installed") && frame.includes("Restart") && frame.includes("Later"),
  )
  await app.renderOnce()
  expect(exited).toBe(false)

  // Later keeps the TUI open; /update still offers Restart for the installed version.
  app.mockInput.pressArrow("left")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => !frame.includes("Update installed"))
  await app.renderOnce()
  expect(exited).toBe(false)

  app.mockInput.pressKey("F6")
  await app.waitForFrame(
    (frame) => frame.includes("Update installed") && frame.includes("Restart") && frame.includes("Later"),
  )
  app.mockInput.pressEnter()
  expect(await app.task).toEqual({ restart: true })
})

test("Restart preserves the active session for relaunch", async () => {
  const session = {
    id: "ses_active",
    title: "Active session",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  let loaded = false
  await using app = await createAppFixture({
    config: { animations: false, update: "notify", keybinds: { "opencode.update": "f6" } },
    args: { sessionID: session.id },
    updater: {
      remote: false,
      subscribe: (notify) => {
        notify({ type: "installed", version: "2.0.0" })
        return () => {}
      },
      check: async () => undefined,
      apply: async () => {},
    },
    fetch: (url) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) {
        loaded = true
        return json({ data: session })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      return undefined
    },
  })
  let exited = false
  void app.task.then(() => {
    exited = true
  })

  await app.ready
  await app.waitFor(() => loaded)
  await app.waitForFrame(
    (frame) => frame.includes("Update installed") && frame.includes("Restart") && frame.includes("Later"),
  )
  await app.renderOnce()
  expect(exited).toBe(false)

  // Later reveals the active session; /update still offers the installed result with Restart.
  app.mockInput.pressArrow("left")
  app.mockInput.pressEnter()
  await app.waitForFrame((frame) => frame.includes("Demo Model") && !frame.includes("Update installed"))
  await app.renderOnce()
  expect(exited).toBe(false)

  app.mockInput.pressKey("F6")
  await app.waitForFrame(
    (frame) => frame.includes("Update installed") && frame.includes("Restart") && frame.includes("Later"),
  )
  app.mockInput.pressEnter()
  expect(await app.task).toEqual({ restart: true, sessionID: session.id })
})
