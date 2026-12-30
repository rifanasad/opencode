import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { Tool } from "@opencode/core/tool"
import { TeamTool } from "@opencode/core/tool/plugin/team"
import fs from "fs"
import os from "os"
import path from "path"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, toolDefinitions, type ToolExecution, toolIdentity } from "./lib/tool"
import { makePluginTestLayer } from "./plugin/fixture"

// Sessions need their location directory to exist.
const ref = Location.Ref.make({
  directory: AbsolutePath.make(fs.mkdtempSync(path.join(os.tmpdir(), "team-tool-"))),
})

type TeamCall = {
  action: "plan" | "update" | "roster"
  plan?: string
  message?: string
  status?: "working" | "blocked" | "done"
}

const replacements = () => [SessionExecution.node.replace(SessionExecution.noopLayer)]

const it = testEffect(makePluginTestLayer(undefined, undefined, replacements()))

const permissionCalls: Permission.AssertInput[] = []
const itPermission = testEffect(
  makePluginTestLayer(
    permissionLayer({
      assert: (input) =>
        Effect.sync(() => {
          permissionCalls.push(input)
        }),
    }),
    undefined,
    replacements(),
  ),
)

const setup = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const registry = yield* Tool.Service
  const kv = yield* KV.Service
  const db = (yield* Database.Service).db
  yield* TeamTool.Plugin.effect(yield* PluginHost.make(yield* Plugin.Service, "test"))
  const root = (input?: { title?: string; agent?: Agent.ID }) => sessions.create({ location: ref, ...input })
  const child = (parentID: Session.ID, input?: { title?: string; agent?: Agent.ID }) =>
    sessions.create({ parentID, ...input })
  const call = (sessionID: Session.ID, input: TeamCall) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: { type: "tool-call", id: "call-team", name: TeamTool.name, input },
    })
  return { sessions, registry, kv, db, root, child, call }
})

const completedText = (result: ToolExecution) => {
  expect(result.status).toBe("completed")
  return result.content?.map((part) => (part.type === "text" ? part.text : "")).join("") ?? ""
}

describe("TeamTool", () => {
  it.effect("registers on the native tool list with codemode disabled", () =>
    Effect.gen(function* () {
      const { registry } = yield* setup
      const listed = (yield* registry.list()).find((tool) => tool.id === TeamTool.name)
      expect(listed?.options).toEqual({ codemode: false })
      const definition = (yield* toolDefinitions(registry)).find((tool) => tool.name === TeamTool.name)
      expect(definition?.description).toContain("Team lead guidance")
      const snapshot = yield* registry.snapshot()
      expect(snapshot.definitions.map((tool) => tool.name)).toContain(TeamTool.name)
    }),
  )

  it.effect("stores a trimmed plan, validates plan input, and shows it in roster", () =>
    Effect.gen(function* () {
      const { kv, root, call } = yield* setup
      const lead = yield* root()
      const missing = yield* call(lead.id, { action: "plan" })
      expect(missing.status).toBe("error")
      expect(missing.error?.message).toContain("non-empty plan")
      const empty = yield* call(lead.id, { action: "plan", plan: "   " })
      expect(empty.status).toBe("error")
      expect(empty.error?.message).toContain("non-empty plan")
      const tooLong = yield* call(lead.id, { action: "plan", plan: "x".repeat(8001) })
      expect(tooLong.status).toBe("error")
      expect(tooLong.error?.message).toContain("8000")

      const saved = yield* call(lead.id, { action: "plan", plan: "  Ship team tool  " })
      const savedText = completedText(saved)
      expect(saved.output).toEqual({ action: "plan", output: savedText })
      expect(savedText).toContain("saved")
      expect(savedText).toContain("roster")
      expect(yield* kv.get(`team:${lead.id}:plan`)).toEqual({
        plan: "Ship team tool",
        updatedAt: expect.any(Number),
      })

      const roster = yield* call(lead.id, { action: "roster" })
      const rosterText = completedText(roster)
      expect(roster.output).toEqual({ action: "roster", output: rosterText })
      expect(rosterText).toContain(`Team lead: ${lead.id}`)
      expect(rosterText).toContain("Ship team tool")
      expect(rosterText).toContain("No team members yet.")
      expect(roster.metadata).toMatchObject({ action: "roster", leadID: lead.id, count: 0 })
    }),
  )

  it.effect("shows members, wakes the lead with updates, and prioritizes done and blocked status", () =>
    Effect.gen(function* () {
      const { db, kv, root, child, call, sessions } = yield* setup
      const lead = yield* root()
      const first = yield* child(lead.id, { title: "  Researcher  ", agent: Agent.ID.make("explore") })
      const second = yield* child(lead.id, { title: "Builder" })
      const third = yield* child(lead.id, { title: "Tester" })
      yield* call(lead.id, { action: "plan", plan: "Lead plan" })

      const empty = yield* call(first.id, { action: "update", message: "   " })
      expect(empty.status).toBe("error")
      const tooLong = yield* call(first.id, { action: "update", message: "x".repeat(4001) })
      expect(tooLong.status).toBe("error")

      const update = yield* call(first.id, {
        action: "update",
        message: "  Investigated auth flow\nnext: write tests  ",
      })
      expect(update.status).toBe("completed")
      expect(update.metadata).toMatchObject({
        action: "update",
        memberID: first.id,
        leadID: lead.id,
        role: "Researcher",
        status: "working",
        delivered: true,
      })
      expect(yield* kv.get(`team:${lead.id}:member:${first.id}`)).toEqual({
        sessionID: first.id,
        role: "Researcher",
        agent: "explore",
        status: "working",
        message: "Investigated auth flow\nnext: write tests",
        updatedAt: expect.any(Number),
      })

      const inbox = yield* SessionInbox.list(db, lead.id)
      const synthetic = inbox.flatMap((item) => (item.type === "synthetic" ? [item] : []))
      expect(synthetic).toHaveLength(1)
      expect(synthetic[0]?.payload.description).toBe("Team update from Researcher")
      expect(synthetic[0]?.payload.metadata).toEqual({
        source: "team",
        memberID: first.id,
        role: "Researcher",
        status: "working",
      })
      expect(synthetic[0]?.payload.metadata).not.toHaveProperty("childID")
      expect(synthetic[0]?.payload.text).toContain("Researcher")
      expect(synthetic[0]?.payload.text).toContain(first.id)
      expect(synthetic[0]?.payload.text).toContain("status: working")
      expect(synthetic[0]?.payload.text).toContain("Investigated auth flow")
      expect(synthetic[0]?.payload.text).toContain("<background-result>")

      const done = yield* call(second.id, { action: "update", message: "  Done building  ", status: "done" })
      expect(done.status).toBe("completed")
      expect(done.metadata).toMatchObject({ status: "done", delivered: true })
      const longMessage = `Blocked on credentials ${"detail ".repeat(60).trim()}`
      const blocked = yield* call(third.id, {
        action: "update",
        message: `  ${longMessage}\n  extra  `,
        status: "blocked",
      })
      expect(blocked.status).toBe("completed")

      const roster = yield* call(lead.id, { action: "roster" })
      const text = completedText(roster)
      expect(roster.metadata).toMatchObject({ action: "roster", leadID: lead.id, count: 3 })
      expect(text).toContain(`Team lead: ${lead.id}`)
      expect(text).toContain("Lead plan")
      expect(text).toContain(
        `- Researcher (explore, unknown) — status: working; sessionID: ${first.id}; last update (working): Investigated auth flow next: write tests`,
      )
      expect(text).toContain(
        `- Builder (unknown, unknown) — status: done; sessionID: ${second.id}; last update (done): Done building`,
      )
      expect(text).toContain(`- Tester (unknown, unknown) — status: blocked; sessionID: ${third.id}; last update (blocked):`)
      expect(text).toContain("Blocked on credentials detail detail")
      expect(text).toContain("…")
      expect(text).not.toContain("extra")
      const listed = yield* sessions.list({ parentID: lead.id, archived: false, order: "asc", limit: 1000 })
      const orderedIDs = listed.data.map((session) => session.id)
      orderedIDs.slice(1).forEach((id, index) => {
        expect(text.indexOf(`sessionID: ${orderedIDs[index]}`)).toBeLessThan(text.indexOf(`sessionID: ${id}`))
      })
      expect([...orderedIDs].sort()).toEqual([first.id, second.id, third.id].sort())
    }),
  )

  it.effect("rejects lead updates and excluded children, and hides archived children from roster", () =>
    Effect.gen(function* () {
      const { sessions, kv, root, child, call } = yield* setup
      const lead = yield* root()
      const genuine = yield* child(lead.id, { title: "Genuine" })
      const codemode = yield* child(lead.id, { title: "CodeMode" })
      yield* sessions.setMetadata({
        sessionID: codemode.id,
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: codemode.id, structured: false } },
      })
      const archived = yield* child(lead.id, { title: "Archived" })
      yield* sessions.archive(archived.id)

      const rootUpdate = yield* call(lead.id, { action: "update", message: "hello" })
      expect(rootUpdate.status).toBe("error")
      expect(rootUpdate.error?.message).toContain("team member")
      const codemodeUpdate = yield* call(codemode.id, { action: "update", message: "hello" })
      expect(codemodeUpdate.status).toBe("error")
      const archivedUpdate = yield* call(archived.id, { action: "update", message: "hello" })
      expect(archivedUpdate.status).toBe("error")
      expect(yield* kv.get(`team:${lead.id}:member:${codemode.id}`)).toBeUndefined()
      expect(yield* kv.get(`team:${lead.id}:member:${archived.id}`)).toBeUndefined()

      const roster = yield* call(lead.id, { action: "roster" })
      const text = completedText(roster)
      expect(roster.metadata).toMatchObject({ action: "roster", leadID: lead.id, count: 1 })
      expect(text).toContain("No shared plan recorded.")
      expect(text).toContain(`sessionID: ${genuine.id}`)
      expect(text).not.toContain(`sessionID: ${codemode.id}`)
      expect(text).not.toContain(`sessionID: ${archived.id}`)
    }),
  )

  it.effect("resolves a member's roster to the parent team and a member with children to its own team", () =>
    Effect.gen(function* () {
      const { root, child, call } = yield* setup
      const lead = yield* root()
      const memberA = yield* child(lead.id, { title: "Researcher", agent: Agent.ID.make("explore") })
      const memberB = yield* child(lead.id, { title: "Builder" })
      yield* call(lead.id, { action: "plan", plan: "Parent plan" })
      yield* call(memberA.id, { action: "update", message: "Researching" })

      const fromMember = yield* call(memberA.id, { action: "roster" })
      const memberText = completedText(fromMember)
      expect(fromMember.metadata).toMatchObject({ action: "roster", leadID: lead.id, count: 2 })
      expect(memberText).toContain(`Team lead: ${lead.id}`)
      expect(memberText).toContain("Parent plan")
      expect(memberText).toContain(`sessionID: ${memberA.id}`)
      expect(memberText).toContain(`sessionID: ${memberB.id}`)

      const ownChild = yield* child(memberA.id, { title: "Subtask" })
      const fromOwnTeam = yield* call(memberA.id, { action: "roster" })
      const ownText = completedText(fromOwnTeam)
      expect(fromOwnTeam.metadata).toMatchObject({ action: "roster", leadID: memberA.id, count: 1 })
      expect(ownText).toContain(`Team lead: ${memberA.id}`)
      expect(ownText).toContain("No shared plan recorded.")
      expect(ownText).toContain(`sessionID: ${ownChild.id}`)
      expect(ownText).not.toContain("Parent plan")
      expect(ownText).not.toContain(`sessionID: ${memberB.id}`)
    }),
  )

  it.effect("stores an update without waking a stopping lead", () =>
    Effect.gen(function* () {
      const { db, kv, root, child, call } = yield* setup
      const lead = yield* root()
      const member = yield* child(lead.id, { title: "Researcher" })
      CodeModeAgents.markStopping(lead.id)
      yield* Effect.gen(function* () {
        const result = yield* call(member.id, { action: "update", message: "Still working" })
        expect(result.status).toBe("completed")
        expect(result.metadata).toMatchObject({ action: "update", delivered: false })
        expect(completedText(result)).toContain("stored; lead not woken")
        expect(yield* kv.get(`team:${lead.id}:member:${member.id}`)).toMatchObject({
          sessionID: member.id,
          message: "Still working",
          status: "working",
        })
        expect(yield* SessionInbox.list(db, lead.id)).toHaveLength(0)
      }).pipe(Effect.ensuring(Effect.sync(() => CodeModeAgents.unmarkStopping(lead.id))))
    }),
  )

  itPermission.effect("checks the team permission action with the action as its resource", () =>
    Effect.gen(function* () {
      permissionCalls.length = 0
      const { root, call } = yield* setup
      const lead = yield* root()
      const result = yield* call(lead.id, { action: "roster" })
      expect(result.status).toBe("completed")
      expect(permissionCalls).toHaveLength(1)
      expect(permissionCalls[0]).toMatchObject({
        action: "team",
        resources: ["roster"],
        save: ["roster"],
        sessionID: lead.id,
        source: { type: "tool", messageID: toolIdentity.messageID },
      })
    }),
  )
})
