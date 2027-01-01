export * as TeamTool from "./team.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Automation } from "@opencode/schema/automation"
import { Effect, Option, Schema } from "effect"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Job } from "../../job.js"
import type { JobList } from "../../job/list.js"
import { KV } from "../../kv.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import type { SessionSchema } from "../../session/schema.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { toolFailure } from "../runtime.js"

export const name = "team"

const MAX_PLAN = 8000
const MAX_MESSAGE = 4000
const MAX_SNIPPET = 300

const Action = Schema.Literals(["plan", "update", "roster"])
const Status = Schema.Literals(["working", "blocked", "done"])

export const Input = Schema.Struct({
  action: Action.annotate({
    description: 'Team operation: "plan" saves the shared plan, "update" reports member progress, "roster" shows the team.',
  }),
  plan: Schema.optionalKey(Schema.String).annotate({
    description: 'Shared plan for action "plan" (required there; trimmed, at most 8000 characters).',
  }),
  message: Schema.optionalKey(Schema.String).annotate({
    description: 'Progress or blocker update for action "update" (required there; trimmed, at most 4000 characters).',
  }),
  status: Status.pipe(Schema.withDecodingDefault(Effect.succeed("working" as const))).annotate({
    description: 'Member status for action "update": "working" (default), "blocked", or "done".',
  }),
})

export const Output = Schema.Struct({
  action: Action,
  output: Schema.String,
})

const PlanRecord = Schema.Struct({
  plan: Schema.String,
  updatedAt: Schema.Finite,
})
type PlanRecord = typeof PlanRecord.Type

const MemberRecord = Schema.Struct({
  sessionID: Schema.String,
  role: Schema.String,
  agent: Schema.String,
  status: Status,
  message: Schema.String,
  updatedAt: Schema.Finite,
})
type MemberRecord = typeof MemberRecord.Type

const decodePlan = Schema.decodeUnknownOption(PlanRecord)
const decodeMember = Schema.decodeUnknownOption(MemberRecord)

const planKey = (sessionID: SessionSchema.ID) => `team:${sessionID}:plan`
const memberPrefix = (leadID: SessionSchema.ID) => `team:${leadID}:member:`
const memberKey = (leadID: SessionSchema.ID, memberID: SessionSchema.ID) =>
  `${memberPrefix(leadID)}${memberID}`

/** The shared plan recorded for a team, if any; the subagent tool briefs new members with it. */
export const readPlan = (kv: KV.Interface, leadID: SessionSchema.ID) =>
  kv.get(planKey(leadID)).pipe(
    Effect.map((value) => (value === undefined ? undefined : Option.getOrUndefined(decodePlan(value))?.plan)),
  )

const roleOf = (session: Pick<SessionSchema.Info, "title" | "agent">) =>
  session.title?.trim() || session.agent || "member"

const delegatedChildren = (backgroundJobs: ReadonlyArray<JobList.Item>) =>
  new Set(backgroundJobs.flatMap((job) => (job.kind === "subagent" ? [job.childSessionID] : [])))

const isGenuineMember = (session: SessionSchema.Info, delegated: ReadonlySet<SessionSchema.ID>) =>
  session.time.archived === undefined &&
  ((!Automation.isRunSession(session.id) && CodeModeAgents.sessionMarker(session.id, session.metadata) === undefined) ||
    delegated.has(session.id))

const updateText = (role: string, memberID: SessionSchema.ID, status: typeof Status.Type, message: string) =>
  [
    `Team update from ${role} (memberID: ${memberID}, status: ${status}):`,
    message,
    "",
    "This is a progress update; the member's final report will still arrive as <background-result>.",
  ].join("\n")

const description = [
  "Coordinate a team of subagent sessions and share results through a durable roster.",
  'action "plan": record the shared team plan for the caller\'s team; members see it through roster.',
  'action "update": a team member (child session) sends a progress, blocker, or completion update to its lead; this wakes the lead with the update. Leads use plan and roster instead.',
  'action "roster": show the resolved team lead, shared plan, and members with status and last updates. A session with its own team members sees its own team; a member without members sees its parent\'s team.',
  "Team lead guidance: record the shared plan, recruit 2-4 members with the subagent tool in parallel, use roster to check status, and integrate every member's final report before answering.",
].join("\n")

export const Plugin = {
  id: "opencode.tool.team",
  effect: Effect.fn("TeamTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const kv = yield* KV.Service
    const jobs = yield* Job.Service
    const permission = yield* Permission.Service

    const callerSession = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      return yield* sessions.get(sessionID).pipe(
        Effect.catchTag("Session.NotFoundError", () =>
          Effect.fail(new ToolFailure({ message: `Session not found: ${sessionID}` })),
        ),
      )
    })

    const childrenOf = Effect.fnUntraced(function* (
      parentID: SessionSchema.ID,
      backgroundJobs: ReadonlyArray<JobList.Item>,
    ) {
      const result = yield* sessions
        .list({ parentID, archived: false, order: "asc", limit: 1000 })
        .pipe(Effect.orDie)
      const delegated = delegatedChildren(backgroundJobs)
      return result.data.filter((child) => isGenuineMember(child, delegated))
    })

    const resolveLead = Effect.fnUntraced(function* (
      caller: SessionSchema.Info,
      backgroundJobs: ReadonlyArray<JobList.Item>,
    ) {
      const own = yield* childrenOf(caller.id, backgroundJobs)
      if (own.length > 0) return caller.id
      const delegated = delegatedChildren(backgroundJobs)
      if (caller.parentID !== undefined && isGenuineMember(caller, delegated)) return caller.parentID
      return caller.id
    })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          description,
          input: Input,
          output: Output,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission
                .assert({
                  action: name,
                  resources: [input.action],
                  save: [input.action],
                  ...Permission.invocation(context),
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Unable to ${input.action} team`, error }),
                  ),
                )

              const caller = yield* callerSession(context.sessionID)

              if (input.action === "plan") {
                const plan = input.plan?.trim()
                if (!plan)
                  return yield* new ToolFailure({
                    message: 'Team action "plan" requires a non-empty plan.',
                  })
                if (plan.length > MAX_PLAN)
                  return yield* new ToolFailure({
                    message: `Team plan is too long (${plan.length} characters; max ${MAX_PLAN}).`,
                  })
                const updatedAt = Date.now()
                yield* kv.set(planKey(caller.id), { plan, updatedAt })
                const output = `Team plan saved for ${caller.id}. Members can view it with team action "roster".`
                return {
                  output: { action: "plan" as const, output },
                  content: output,
                  metadata: { action: "plan", sessionID: caller.id, leadID: caller.id },
                }
              }

              if (input.action === "update") {
                const message = input.message?.trim()
                if (!message)
                  return yield* new ToolFailure({
                    message: 'Team action "update" requires a non-empty message.',
                  })
                if (message.length > MAX_MESSAGE)
                  return yield* new ToolFailure({
                    message: `Team update message is too long (${message.length} characters; max ${MAX_MESSAGE}).`,
                  })
                const backgroundJobs = yield* jobs.backgroundJobs
                const delegated = delegatedChildren(backgroundJobs)
                if (caller.parentID === undefined || !isGenuineMember(caller, delegated))
                  return yield* new ToolFailure({
                    message: "Team updates can only be sent by a team member session; leads use team action plan or roster.",
                  })
                const leadID = caller.parentID
                const role = roleOf(caller)
                const agent = caller.agent ?? "unknown"
                yield* kv.set(memberKey(leadID, caller.id), {
                  sessionID: caller.id,
                  role,
                  agent,
                  status: input.status,
                  message,
                  updatedAt: Date.now(),
                })

                let delivered = false
                if (!CodeModeAgents.isStopping(leadID) && !CodeModeAgents.isStopping(caller.id)) {
                  const parentExists = yield* sessions.get(leadID).pipe(
                    Effect.as(true),
                    Effect.catchTag("Session.NotFoundError", () => Effect.succeed(false)),
                  )
                  if (parentExists)
                    delivered = yield* sessions
                      .synthetic({
                        sessionID: leadID,
                        text: updateText(role, caller.id, input.status, message),
                        description: `Team update from ${role}`,
                        metadata: { source: "team", memberID: caller.id, role, status: input.status },
                      })
                      .pipe(
                        Effect.as(true),
                        Effect.catchTag("Session.SyntheticConflictError", () => Effect.succeed(false)),
                        Effect.catchTag("Session.NotFoundError", () => Effect.succeed(false)),
                      )
                }
                const output = delivered
                  ? `Team update stored and delivered to lead ${leadID}.`
                  : "Team update stored; lead not woken."
                return {
                  output: { action: "update" as const, output },
                  content: output,
                  metadata: {
                    action: "update",
                    memberID: caller.id,
                    leadID,
                    role,
                    agent,
                    status: input.status,
                    delivered,
                  },
                }
              }

              const backgroundJobs = yield* jobs.backgroundJobs
              const leadID = yield* resolveLead(caller, backgroundJobs)
              const members = yield* childrenOf(leadID, backgroundJobs)
              const planValue = yield* kv.get(planKey(leadID))
              const plan = planValue === undefined ? undefined : Option.getOrUndefined(decodePlan(planValue))
              const prefix = memberPrefix(leadID)
              const entries = yield* KV.scanAll(kv, prefix)
              const records = new Map(
                entries.flatMap((entry) => {
                  const record = Option.getOrUndefined(decodeMember(entry.value))
                  return record ? [[entry.key.slice(prefix.length), record] as const] : []
                }),
              )
              const active = yield* sessions.active
              const running = new Set(
                backgroundJobs.flatMap((job) =>
                  job.kind === "subagent" && job.status === "running" && job.sessionID === leadID
                    ? [job.childSessionID]
                    : [],
                ),
              )
              const statusOf = (child: SessionSchema.Info, record: MemberRecord | undefined) => {
                if (record?.status === "done" || record?.status === "blocked") return record.status
                if (active.has(child.id) || running.has(child.id)) return "running"
                if (record?.status === "working") return "working"
                return child.outcome ?? "idle"
              }
              const formatModel = (model: SessionSchema.Info["model"]) => {
                if (!model) return "unknown"
                const variant = model.variant ? `#${model.variant}` : ""
                return `${model.providerID}/${model.id}${variant}`
              }
              const lines = members.map((child) => {
                const record = records.get(child.id)
                const role = record?.role || roleOf(child)
                const agent = child.agent ?? record?.agent ?? "unknown"
                const model = formatModel(child.model)
                const status = statusOf(child, record)
                const update = record
                  ? `; last update (${record.status}): ${SubagentCompletion.truncate(SubagentCompletion.clean(record.message), MAX_SNIPPET)}`
                  : ""
                return `- ${role} (${agent}, ${model}) — status: ${status}; sessionID: ${child.id}${update}`
              })
              const planText = plan?.plan ?? "No shared plan recorded."
              const output = [
                `Team lead: ${leadID}`,
                "Shared plan:",
                planText,
                members.length === 0 ? "No team members yet." : "Team members:",
                ...lines,
              ].join("\n")
              return {
                output: { action: "roster" as const, output },
                content: output,
                metadata: { action: "roster", leadID, count: members.length },
              }
            }).pipe(Effect.mapError(toolFailure("Unable to run team action"))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
