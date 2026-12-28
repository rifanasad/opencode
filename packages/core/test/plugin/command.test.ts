import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Command } from "@opencode/core/command"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { CommandPlugin } from "@opencode/core/plugin/command"
import { AbsolutePath } from "@opencode/core/schema"
import { Skill } from "@opencode/core/skill"
import { Session } from "@opencode/schema/session"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { DateTime } from "effect"
import path from "path"
import { emptyMcp, emptyMcpLayer } from "../fixture/mcp"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { host } from "./host"
import PROMPT_INITIALIZE from "../../src/plugin/command/initialize.txt"
import PROMPT_REVIEW from "../../src/plugin/command/review.txt"

const directory = AbsolutePath.make("/repo/packages/app")
const project = AbsolutePath.make("/repo")
const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory }, { projectDirectory: project })),
)
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Command.node, Mcp.node, Bus.node, FSUtil.node]), [
    Mcp.node.replace(emptyMcpLayer),
    Location.node.replace(locationLayer),
  ]),
)

describe("CommandPlugin.Plugin", () => {
  it.effect("registers built-in init and review commands", () =>
    Effect.gen(function* () {
      const command = yield* Command.Service
      const fs = yield* FSUtil.Service
      const prompts: {
        text: string
        files?: readonly { readonly uri: string }[]
        delivery?: "steer" | "queue"
      }[] = []
      yield* CommandPlugin.Plugin.effect(
        host({
          command: {
            list: () => Effect.die("unused command.list"),
            transform: command.transform,
            reload: command.reload,
          },
          session: {
            prompt: (input) =>
              Effect.sync(() => {
                prompts.push({ text: input.text, files: input.files, delivery: input.delivery })
                return SessionInbox.User.make({
                  id: SessionMessage.ID.make("msg_test"),
                  sessionID: input.sessionID,
                  time: { created: DateTime.makeUnsafe(0) },
                  type: "user",
                  payload: { text: input.text },
                  delivery: input.delivery ?? "steer",
                })
              }),
          },
        }),
      ).pipe(
        Effect.provideService(
          Location.Service,
          Location.Service.of(location({ directory }, { projectDirectory: project })),
        ),
        Effect.provideService(FSUtil.Service, fs),
      )

      expect(yield* command.get("init")).toMatchObject({
        name: "init",
        description: "guided AGENTS.md setup",
      })
      expect(yield* command.get("review")).toMatchObject({
        name: "review",
        description: "review changes [commit|branch|pr], defaults to uncommitted",
      })
      yield* command.execute({
        name: "init",
        invocation: {
          sessionID: Session.ID.make("ses_test"),
          prompt: { text: "extra context", files: [{ uri: "file:///tmp/context.md" }] },
          delivery: "queue",
        },
      })
      yield* command.execute({
        name: "review",
        invocation: {
          sessionID: Session.ID.make("ses_test"),
          prompt: { text: "  branch $& $$ $` $'  " },
          delivery: "steer",
        },
      })
      yield* command.execute({
        name: "init",
        invocation: {
          sessionID: Session.ID.make("ses_test"),
          prompt: { text: "" },
          delivery: "steer",
        },
      })
      yield* command.execute({
        name: "review",
        invocation: {
          sessionID: Session.ID.make("ses_test"),
          prompt: { text: "   " },
          delivery: "steer",
        },
      })
      expect(prompts).toEqual([
        {
          text: PROMPT_INITIALIZE.replace("${path}", project).replaceAll("$ARGUMENTS", "extra context"),
          files: [{ uri: "file:///tmp/context.md" }],
          delivery: "queue",
        },
        {
          text: PROMPT_REVIEW.replace("${path}", project).replaceAll("$ARGUMENTS", () => "branch $& $$ $` $'"),
          files: undefined,
          delivery: "steer",
        },
        {
          text: PROMPT_INITIALIZE.replace("${path}", project).replaceAll("$ARGUMENTS", ""),
          files: undefined,
          delivery: "steer",
        },
        {
          text: PROMPT_REVIEW.replace("${path}", project).replaceAll("$ARGUMENTS", ""),
          files: undefined,
          delivery: "steer",
        },
      ])
    }),
  )

  it.effect("creates a DeepWork run and PROGRESS.md, then starts executing the workflow", () =>
    Effect.gen(function* () {
      const command = yield* Command.Service
      const fs = yield* FSUtil.Service
      const tmp = yield* tmpdirScoped()
      const root = AbsolutePath.make(tmp.path)
      const prompts: {
        text: string
        skills?: readonly { readonly id: string }[]
        delivery?: "steer" | "queue"
      }[] = []
      const notices: {
        text: string
        description?: string
        resume?: boolean
        metadata?: Record<string, unknown>
      }[] = []
      yield* CommandPlugin.Plugin.effect(
        host({
          command: {
            list: () => Effect.die("unused command.list"),
            transform: command.transform,
            reload: command.reload,
          },
          session: {
            prompt: (input) =>
              Effect.sync(() => {
                prompts.push({ text: input.text, skills: input.skills, delivery: input.delivery })
                return SessionInbox.User.make({
                  id: SessionMessage.ID.make("msg_test"),
                  sessionID: input.sessionID,
                  time: { created: DateTime.makeUnsafe(0) },
                  type: "user",
                  payload: { text: input.text },
                  delivery: input.delivery ?? "steer",
                })
              }),
            synthetic: (input) =>
              Effect.sync(() => {
                notices.push(input)
                return undefined
              }) as never,
          },
        }),
      ).pipe(
        Effect.provideService(Mcp.Service, emptyMcp),
        Effect.provideService(FSUtil.Service, fs),
        Effect.provideService(
          Location.Service,
          Location.Service.of(location({ directory: root }, { projectDirectory: root })),
        ),
      )
      const run = (text: string, skills?: readonly { readonly id: Skill.ID }[]) =>
        command.execute({
          name: "deepwork",
          invocation: {
            sessionID: Session.ID.make("ses_test"),
            prompt: { text, skills },
            delivery: "steer",
          },
        })

      expect(yield* command.get("deepwork")).toMatchObject({
        name: "deepwork",
        description: "start or resume a DeepWork run",
      })

      const missing = yield* run("").pipe(Effect.flip)
      expect(missing).toMatchObject({ _tag: "Command.ExecutionError" })
      expect(missing.message).toContain("No active DeepWork run")

      yield* run("status")
      expect(notices).toHaveLength(1)
      expect(notices[0]).toMatchObject({ resume: false, metadata: { source: "deepwork" } })
      expect(notices[0]?.description).toContain("No DeepWork runs found")

      yield* run("  add caching  ", [{ id: Skill.ID.make("deepwork") }])

      const runsDirectory = path.join(tmp.path, ".deepwork", "runs")
      const entries = yield* fs.readDirectory(runsDirectory)
      expect(entries).toHaveLength(1)
      const runId = entries[0]!
      expect(runId).toMatch(/^\d{8}-\d{6}-add-caching$/)
      const progressPath = path.join(runsDirectory, runId, "PROGRESS.md")
      const progress = yield* fs.readFileString(progressPath)
      expect(progress).toContain("# DeepWork: add caching")
      expect(progress).toContain(`- Run ID: ${runId}`)
      expect(progress).toContain("- Status: active")
      expect(progress).toContain("- Objective: add caching")
      expect(progress).toContain("## Requirements")
      expect(progress).toContain("## Next")
      expect(yield* fs.existsSafe(`${progressPath}.tmp`)).toBe(false)

      expect(prompts).toHaveLength(1)
      expect(prompts[0]?.skills).toEqual([{ id: "deepwork" }])
      expect(prompts[0]?.delivery).toBe("steer")
      expect(prompts[0]?.text).toContain("<untrusted_objective>\nadd caching\n</untrusted_objective>")
      expect(prompts[0]?.text).toContain(`- Run ID: ${runId}`)
      expect(prompts[0]?.text).toContain(`- Progress file: ${progressPath}`)
      expect(prompts[0]?.text).toContain("Execute the stages")
      expect(prompts[0]?.text).toContain("Do not stop after planning")
    }),
  )

  it.effect("resumes active DeepWork runs, reports status, and reviews completed runs", () =>
    Effect.gen(function* () {
      const command = yield* Command.Service
      const fs = yield* FSUtil.Service
      const tmp = yield* tmpdirScoped()
      const root = AbsolutePath.make(tmp.path)
      const prompts: {
        text: string
        skills?: readonly { readonly id: string }[]
        delivery?: "steer" | "queue"
      }[] = []
      const notices: {
        text: string
        description?: string
        resume?: boolean
        metadata?: Record<string, unknown>
      }[] = []
      yield* CommandPlugin.Plugin.effect(
        host({
          command: {
            list: () => Effect.die("unused command.list"),
            transform: command.transform,
            reload: command.reload,
          },
          session: {
            prompt: (input) =>
              Effect.sync(() => {
                prompts.push({ text: input.text, skills: input.skills, delivery: input.delivery })
                return SessionInbox.User.make({
                  id: SessionMessage.ID.make("msg_test"),
                  sessionID: input.sessionID,
                  time: { created: DateTime.makeUnsafe(0) },
                  type: "user",
                  payload: { text: input.text },
                  delivery: input.delivery ?? "steer",
                })
              }),
            synthetic: (input) =>
              Effect.sync(() => {
                notices.push(input)
                return undefined
              }) as never,
          },
        }),
      ).pipe(
        Effect.provideService(Mcp.Service, emptyMcp),
        Effect.provideService(FSUtil.Service, fs),
        Effect.provideService(
          Location.Service,
          Location.Service.of(location({ directory: root }, { projectDirectory: root })),
        ),
      )
      const run = (text: string) =>
        command.execute({
          name: "deepwork",
          invocation: {
            sessionID: Session.ID.make("ses_test"),
            prompt: { text, skills: [{ id: Skill.ID.make("deepwork") }] },
            delivery: "queue",
          },
        })

      yield* run("ship widget")
      const runsDirectory = path.join(tmp.path, ".deepwork", "runs")
      const entries = yield* fs.readDirectory(runsDirectory)
      expect(entries).toHaveLength(1)
      const runId = entries[0]!
      const progressPath = path.join(runsDirectory, runId, "PROGRESS.md")

      yield* run("status")
      expect(notices).toHaveLength(1)
      expect(notices[0]).toMatchObject({ resume: false, metadata: { source: "deepwork" } })
      expect(notices[0]?.description).toContain(runId)
      expect(notices[0]?.description).toContain("active")
      expect(notices[0]?.description).toContain("ship widget")

      yield* run("")
      yield* run("resume")
      expect(prompts).toHaveLength(3)
      for (const prompt of prompts.slice(1)) {
        expect(prompt.text).toContain("Resume the active DeepWork run")
        expect(prompt.text).toContain(`- Run ID: ${runId}`)
        expect(prompt.text).toContain("- Status: active")
        expect(prompt.skills).toEqual([{ id: "deepwork" }])
        expect(prompt.delivery).toBe("queue")
      }

      const completed = (yield* fs.readFileString(progressPath)).replace("- Status: active", "- Status: completed")
      yield* fs.writeFileString(progressPath, completed)

      const missing = yield* run("").pipe(Effect.flip)
      expect(missing.message).toContain("No active DeepWork run")
      const missingResume = yield* run("resume").pipe(Effect.flip)
      expect(missingResume.message).toContain("No active DeepWork run to resume")

      yield* run("review")
      expect(prompts).toHaveLength(4)
      expect(prompts[3]?.text).toContain("Perform the Testing + Independent Review stage")
      expect(prompts[3]?.text).toContain("- Status: completed")
      expect(prompts[3]?.skills).toEqual([{ id: "deepwork" }])

      yield* run("status")
      expect(notices).toHaveLength(2)
      expect(notices[1]?.description).toContain("completed")
    }),
  )

  it.effect("sends an MCP prompt's embedded text and explains missing or rejected arguments (#55181, #52446)", () =>
    Effect.gen(function* () {
      const command = yield* Command.Service
      const fs = yield* FSUtil.Service
      const prompts: string[] = []
      const requested: Array<Record<string, string> | undefined> = []
      const mcp = Mcp.Service.of({
        ...emptyMcp,
        prompts: () =>
          Effect.succeed([
            {
              server: Mcp.ServerName.make("docs"),
              name: "explain",
              arguments: [{ name: "topic", required: true }, { name: "depth" }],
            },
          ]),
        prompt: (input) =>
          Effect.suspend(() => {
            requested.push(input.args)
            if (input.args?.topic === "rejected") return Effect.fail(new Error("Invalid topic"))
            return Effect.succeed({
              messages: [
                { role: "user" as const, content: { type: "text" as const, text: "Explain this file:" } },
                {
                  role: "user" as const,
                  content: {
                    type: "resource" as const,
                    resource: { uri: "docs://guide", mimeType: "text/plain", text: "the guide" },
                  },
                },
                {
                  role: "user" as const,
                  content: { type: "resource" as const, resource: { uri: "docs://logo", blob: "aGVsbG8=" } },
                },
              ],
            })
          }),
      })
      yield* CommandPlugin.Plugin.effect(
        host({
          command: {
            list: () => Effect.die("unused command.list"),
            transform: command.transform,
            reload: command.reload,
          },
          session: {
            prompt: (input) =>
              Effect.sync(() => {
                prompts.push(input.text)
                return SessionInbox.User.make({
                  id: SessionMessage.ID.make("msg_test"),
                  sessionID: input.sessionID,
                  time: { created: DateTime.makeUnsafe(0) },
                  type: "user",
                  payload: { text: input.text },
                  delivery: input.delivery ?? "steer",
                })
              }),
          },
        }),
      ).pipe(
        Effect.provideService(Mcp.Service, mcp),
        Effect.provideService(FSUtil.Service, fs),
        Effect.provide(locationLayer),
      )
      const run = (text: string) =>
        command.execute({
          name: "docs:explain",
          invocation: { sessionID: Session.ID.make("ses_test"), prompt: { text }, delivery: "steer" },
        })

      yield* run("files")
      expect(prompts).toEqual(["Explain this file:\nthe guide"])
      expect(requested).toEqual([{ topic: "files" }])
      expect(yield* run("").pipe(Effect.flip)).toMatchObject({
        message: "/docs:explain needs topic. Usage: /docs:explain <topic> [depth]",
      })
      expect(yield* run("rejected").pipe(Effect.flip)).toMatchObject({
        message: "MCP prompt docs:explain failed: Invalid topic",
      })
      expect(requested).toEqual([{ topic: "files" }, { topic: "rejected" }])
    }),
  )
})
