/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

test("clicking the background hint moves running work to the background", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_background_hint",
    title: "Background hint fixture",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const messages = [
    { type: "user", id: "msg_user", text: "Run the build", time: { created: 1 } },
    {
      type: "assistant",
      id: "msg_assistant",
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      time: { created: 2 },
      content: [
        {
          type: "tool",
          id: "tool_shell",
          name: "shell",
          time: { created: 2, ran: 2 },
          state: {
            status: "running",
            input: { command: "bun run build" },
            metadata: {},
          },
        },
      ],
    },
  ]
  let backgroundRequests = 0
  await using setup = await createAppFixture({
    width: 100,
    height: 30,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: session.id },
    fetch: (url, request) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [...messages].reverse(), cursor: {} })
      if (url.pathname === `/api/session/${session.id}/inbox` || url.pathname === `/api/session/${session.id}/permission`)
        return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/background` && request.method === "POST") {
        backgroundRequests++
        return new Response(null, { status: 204 })
      }
      return undefined
    },
  })

  await setup.waitForFrame((frame) => frame.includes("Run the build"))
  await Bun.sleep(3_200)
  const frame = await setup.waitForFrame((value) => value.includes("move running work to the background"))
  const rows = frame.split("\n")
  const row = rows.findIndex((line) => line.includes("Press") && line.includes("move running work"))
  expect(row).toBeGreaterThanOrEqual(0)
  const x = rows[row]!.indexOf("ctrl+b")
  expect(x).toBeGreaterThanOrEqual(0)

  await setup.mockMouse.click(x, row)
  await setup.waitForFrame(() => backgroundRequests === 1)
  expect(backgroundRequests).toBe(1)
})
