export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect, Predicate, Schema } from "effect"
import path from "path"
import { Agent } from "../../agent.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { KV } from "../../kv.js"
import { Model } from "../../model.js"
import { readRecent } from "../../model-preference.js"
import { Permission } from "../../permission.js"
import { Provider } from "../../provider.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { TeamTool } from "./team.js"

export const name = "subagent"

/** Caps the lead's shared plan injected into a new member's opening brief. */
const PLAN_BRIEF_MAX = 4000

export const backgroundResult = (sessionID: SessionSchema.ID) => ({
  sessionID,
  status: "running" as const,
  output: [
    `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it goes idle.`,
    "Add this team member to your roster (role, assignment, sessionID, status) and continue lead work or recruit other members in parallel.",
    "DO NOT sleep, poll, proactively check on this member's progress, or duplicate this member's work.",
    "To send follow-ups, requested revisions, or more work to this member, call subagent again with this sessionID.",
  ].join("\n"),
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
  }),
  description: Schema.String.annotate({
    description:
      "A short 3-5 word role label for this team member, displayed to the user (for example 'API researcher — auth flow')",
  }),
  prompt: Schema.String.annotate({
    description: "The task, scope, constraints, and deliverable for this team member",
  }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model; image and decision models can\'t run subagents. Pick from the recent models or free-tier models (OpenCode: big-pickle and "*-free"; Kilo: "*-free" and ":free") listed below, or search with the models tool (recent=true, or free=true with provider="opencode" or provider="kilo"). The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID.',
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description:
      "Send a follow-up, revision, or new assignment to an existing team member, running or finished. Omit to recruit a new one.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literal("running"),
  output: Schema.String,
})
export const description = [
  "Spawns an agent in a child session to work on the specified task.",
  'Subagents always run in the background: the call returns immediately with a sessionID, and you receive a `<background-result kind="subagent">` message when the child goes idle.',
  "TEAM RECRUITMENT: When the user asks you to use a subagent or subagents, delegate, or form a team, you are the team lead. Plan the work, define distinct roles, and recruit a team of 2-4 members by calling this tool in parallel in the same turn. Give each member a role-named description and a complete brief in prompt. Keep a roster of each member's sessionID, role, assignment, and status. Continue useful lead work while they run; do not duplicate delegated work or end the task after launching the team. When the `team` tool is available, record the shared plan with `team` action `plan`, check live status with `team` action `roster`, and members send brief progress or blocker updates with `team` action `update`.",
  "Each member starts with fresh context, so include all relevant context and instructions when you don't pass a sessionID. Reuse an existing member with sessionID for follow-ups, revisions, or more work.",
  "If a member's report says its model hit a rate or usage limit, do not retry it in a loop: continue other team work and follow up with that sessionID later, or retry now with a different `model`.",
  "Integrate and verify every member's result before your final answer. Use a single member only for a genuinely small one-off task or when the user explicitly asks for one.",
  "Do not sleep, poll, or proactively check on a member's progress; reports wake you when a member goes idle.",
].join("\n")

export const Plugin = {
  id: "opencode.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const models = yield* Model.Service
    const subagents = yield* SubagentJob.Service
    const kv = yield* KV.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service

    const resolveModel = (input: string) => resolveModelRef(models, input)

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              const limit = yield* SubagentDepth.reached(parent, sessions, config).pipe(
                Effect.mapError(
                  (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
                ),
              )
              if (limit !== undefined)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
                })
              const agent = yield* agents.resolve(input.agent)
              if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${input.agent}` })
              if (agent.mode === "primary")
                return yield* new ToolFailure({ message: `Agent ${input.agent} cannot run as a subagent` })
              yield* permission
                .assert({
                  action: name,
                  resources: [agent.id],
                  save: [agent.id],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))

              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions
                      .get(input.sessionID)
                      .pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({ message: `Subagent session not found: ${input.sessionID}`, error }),
                        ),
                      )
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              // A Code Mode agent() child is closed when its call returns and can't be prompted again; refuse it
              // before switching its agent or model so a closed child is left as it was.
              if (
                existing !== undefined &&
                (CodeModeAgents.isClosedWorker(existing.id, existing.metadata) ||
                  CodeModeAgents.isStopping(existing.id))
              )
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is a closed Code Mode agent() child and can't be continued. Start a new subagent instead (omit sessionID).`,
                })
              const override = input.model === undefined ? undefined : yield* resolveModel(input.model)
              // Continuing with a different agent switches the child, mirroring create semantics
              // where an explicit model wins over the agent's configured model, which wins over the inherited one.
              if (existing !== undefined) {
                const switched = existing.agent !== agent.id
                const model = override ?? (switched ? agent.model : undefined)
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  model === undefined ? Effect.void : sessions.switchModel({ sessionID: existing.id, model }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              // A subagent is an independent conversation; don't implicitly inherit persistent reasoning.
              const inherited =
                parent.model?.variant === "persistent"
                  ? Model.Ref.make({ id: parent.model.id, providerID: parent.model.providerID })
                  : parent.model
              const model = override ?? agent.model ?? inherited
              const child =
                existing ??
                (yield* sessions
                  .create({
                    parentID: context.sessionID,
                    title: input.description,
                    agent: agent.id,
                    model,
                  })
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new ToolFailure({
                          message:
                            error._tag === "Session.FolderNotFoundError"
                              ? error.message
                              : `Parent session not found: ${context.sessionID}`,
                          error,
                        }),
                    ),
                  ))

              // A child that is not draining yet must be admitted without waking: the job's resume
              // owns the start, so the period cannot run before its boundary is registered.
              const running =
                existing !== undefined &&
                ((yield* sessions.active).has(existing.id) || (yield* jobs.get(existing.id))?.status === "running")
              yield* context.progress({ sessionID: child.id, status: "running" })

              // New children inherit the parent session's permissions, so the child's effective policy decides
              // whether it can see and use the team tool.
              const childPolicy = Permission.Policy.fromRules(
                agent.permissions,
                (existing?.permissions ?? parent.permissions) ?? [],
              )
              const teamPrompt = Permission.Policy.isActionDenied(childPolicy, "team")
                ? []
                : [
                    "You are a member of your lead's team. Use the `team` tool: action `roster` reads the shared plan and your teammates; action `update` sends brief progress or blocker updates to your lead. Your final response is your report to the lead.",
                  ]
              // A plan recorded before recruitment briefs the member up front; one recorded later stays
              // reachable through the roster the member prompt points at.
              const plan = existing === undefined ? yield* TeamTool.readPlan(kv, context.sessionID) : undefined
              const planBrief =
                plan === undefined
                  ? []
                  : [
                      `Shared team plan from your lead${plan.length > PLAN_BRIEF_MAX ? " (truncated; read the full plan with team action roster)" : ""}:`,
                      plan.length > PLAN_BRIEF_MAX ? `${plan.slice(0, PLAN_BRIEF_MAX)}…` : plan,
                    ]

              yield* sessions
                .prompt({
                  sessionID: child.id,
                  text:
                    existing === undefined
                      ? ["You are a subagent spawned by another session.", ...teamPrompt, ...planBrief, input.prompt].join(
                          "\n",
                        )
                      : input.prompt,
                  ...(running ? {} : { resume: false }),
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
                  ),
                )

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              yield* subagents.start(recovery)
              return backgroundResult(child.id)
            }).pipe(
              Effect.map((output) => ({
                output,
                content: output.output,
                metadata: { sessionID: output.sessionID, status: output.status },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        if (event.input.model !== "" && event.input.sessionID !== "") return
        const input = { ...event.input }
        if (input.model === "") delete input.model
        if (input.sessionID === "") delete input.sessionID
        event.input = input
      }),
    )

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const available = (yield* agents.list())
          .filter(
            (agent) =>
              agent.mode !== "primary" &&
              !agent.hidden &&
              Permission.evaluate(name, agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        const catalog = yield* models.available()
        const byRef = new Map(catalog.map((model) => [`${model.providerID}/${model.id}`, model]))
        const recent = (yield* readRecent(fs, path.join(global.state, "model.json"))).flatMap((item) => {
          const model = byRef.get(`${item.providerID}/${item.modelID}`)
          return model ? [model] : []
        })
        const freeProviders = [
          { id: Provider.ID.opencode, name: "OpenCode" },
          { id: Provider.ID.make("kilo"), name: "Kilo" },
        ]
        const sections: string[] = [
          "Team recruitment: when the user asks for a subagent or subagents, delegation, or a team, act as team lead: recruit 2-4 members with distinct roles in parallel, keep a roster, follow up with sessionID, and integrate every report. When the `team` tool is available, record the plan with `team` action `plan`, check `team` action `roster`, and members send progress or blocker updates with `team` action `update`.",
        ]
        if (available.length > 0)
          sections.push(
            "",
            "Available subagents:",
            ...available.map(
              (agent) =>
                `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`,
            ),
          )
        if (recent.length > 0)
          sections.push(
            "",
            "Recent models for the subagent `model` parameter (providerID/modelID):",
            ...recent.map((model) => `- ${model.providerID}/${model.id}: ${model.name}`),
          )
        for (const provider of freeProviders) {
          const free = catalog.filter((model) => model.providerID === provider.id && Model.isFree(model))
          if (free.length === 0) continue
          sections.push(
            "",
            `${provider.name} free-tier models for the subagent \`model\` parameter (providerID/modelID):`,
            ...free.map((model) => `- ${model.providerID}/${model.id}: ${model.name}`),
          )
        }
        if (sections.length === 0) return
        tool.description = [tool.description, "", ...sections].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}

/** A model a caller named as "providerID/modelID" or "providerID/modelID#variant", checked to be an available chat model. */
export const resolveModelRef = Effect.fn("SubagentTool.resolveModel")(function* (
  models: Model.Interface,
  input: string,
) {
  return yield* Model.resolveRef(models, input).pipe(
    Effect.mapError((error) => new ToolFailure({ message: error.reason })),
  )
})
