<!--
  Built-in skill. Name and description are registered in code at
  packages/core/src/plugin/skill.ts. The /deepwork command in
  packages/core/src/plugin/command.ts attaches this skill to its prompt.

  Provenance: derived from https://github.com/alvinunreal/oh-my-opencode-slim,
  then modified by this fork ("kekuatan kosmik"): run kickoff writes
  .deepwork/runs/<RUN_ID>/PROGRESS.md, modes objective/resume/status/review,
  and our own adjustments. Preserve these during upstream sync.
-->

# DeepWork

DeepWork is a disciplined, resumable workflow for substantial engineering work. It combines adaptive planning, deep research and verification, TDD where it fits, independent review, and a single project-scoped progress file. Use it for work that spans multiple files, steps, or sessions. For a trivial one-step edit, do the work directly and skip the ceremony.

The entry points are the `/deepwork` command and the `@deepwork` skill mention. Both activate this skill. `/deepwork <objective>` creates `.deepwork/runs/<RUN_ID>/PROGRESS.md` from the template and starts executing this workflow immediately; `/deepwork` or `/deepwork resume` resumes the most recently updated active run, `status` lists runs, and `review` enters the Testing + Independent Review stage for the latest run.

## Non-negotiable rules

- **One progress file only.** Persistent state lives exclusively in `.deepwork/runs/<RUN_ID>/PROGRESS.md` inside the current project directory. Do not create JSON state, databases, event journals, checkpoint/receipt directories, per-step reports, or dumps of full tool output or conversation transcripts. Scratch files are temporary and must be removed before finishing.
- **Project scope only.** Never write DeepWork state outside the current project. Resolve paths under the project root; reject `..`, absolute paths, symlink escapes, and any path that leaves the project. Respect `.gitignore`; if `.deepwork/` is ignored, keep it out of git.
- **Atomic updates.** Update `PROGRESS.md` by writing the complete new content to a temporary file in the same directory (for example `PROGRESS.md.tmp`) and renaming it over `PROGRESS.md`. Never append partially or edit in place without an atomic replace.
- **Milestones only.** Update `PROGRESS.md` at major milestones: run start, after specification/plan changes, after a task completes or blocks, after review/fix cycles, and at final verification. Do not rewrite it after every command or tool call.
- **No fabricated evidence.** Record only what was actually observed: commands, files, diffs, test results, review findings. Mark anything unverified as unverified. Never claim a test passed, a file exists, or a review happened without evidence.
- **MUST failures block completion.** A failing MUST requirement blocks completion; mark the related task `Blocked` or `Failed`, report the gap plainly, and never declare done while a MUST requirement is unmet.
- **No automatic git side effects.** Do not commit, push, force-push, deploy, publish, or open pull requests unless the user explicitly asks. Ask before destructive or irreversible operations, and inspect `git status` before touching the working tree.
- **Respect existing work.** Read files and git state before editing. Never discard uncommitted user changes. Stay within the permissions granted by the user and the session; do not escalate privileges or bypass approvals.

## Progress file format

Create `.deepwork/runs/<RUN_ID>/PROGRESS.md` where `<RUN_ID>` is `YYYYMMDD-HHMMSS-<short-slug>` (for example `20261228-142530-update-checker`). Keep the file compact, structured, and human-readable:

```markdown
# DeepWork: <title>

- Run ID: <RUN_ID>
- Status: active | blocked | completed
- Objective: <one or two sentences>
- Started: <timestamp>
- Updated: <timestamp>

## Stage
Current stage and what triggered the latest transition.

## Requirements
- R1 [MUST] ...
- R2 [SHOULD] ...
- R3 [MAY] ...

## Tasks
- T1 [P1] [Completed] Goal: ... | Scope: ... | Depends: none | Done: ...
- T2 [P1] [Pending] Goal: ... | Scope: ... | Depends: T1 | Done: ...

## Findings
- Concise verified findings, decisions, and evidence references (path:line, command result).

## Review & Verification
- Test/review status, fix cycles used per issue, blockers, and remaining risks.

## Next
- The immediate next action for resuming.
```

Each task must include an ID, goal, priority, dependencies, scope, done criteria, and status (`Pending`, `Running`, `Completed`, `Blocked`, or `Failed`). Keep findings evidence-backed and short; link to files and command results instead of pasting logs. Update the `Updated` timestamp on every milestone write.

## Adaptive workflow stages

Run the stages in the order that fits the task. Skip a stage only when it genuinely adds nothing, and say why in `PROGRESS.md`. Revisit earlier stages when evidence changes the problem; this is a loop, not a rigid pipeline.

1. **Objective Analysis** — restate the objective, constraints, success criteria, affected areas, and open questions. Identify what "done" means.
2. **Brainstorming** — consider at least two viable approaches for non-trivial work, compare trade-offs, and pick a direction with reasons.
3. **Deep Research** — inspect the repository, git history, docs, tests, and dependencies; verify assumptions in source rather than memory. Use parallel subagents for independent investigation when helpful.
4. **Architecture Analysis** — map components, data flow, boundaries, failure modes, and integration points touched by the change.
5. **Specification** — write requirements classified as `MUST`, `SHOULD`, or `MAY`, each with a verifiable acceptance check. MUST requirements gate completion.
6. **Planning** — decompose work into the task list with IDs, priorities, dependencies, scope, and done criteria. Keep it dynamic: add, split, reorder, or drop tasks as knowledge improves. Only one task is actively `Running`.
7. **Implementation** — follow the plan and keep changes minimal and consistent with the codebase. Use TDD where it fits: write or update a failing test first, make it pass, then refactor. Update `PROGRESS.md` when tasks complete or plans change.
8. **Debugging** — when something fails or behaves unexpectedly, form multiple hypotheses, investigate with evidence, find the root cause, fix minimally, and add a regression test. Do not paper over failures or weaken assertions to pass.
9. **Testing + Independent Review** — run the relevant test suite, type checks, and linters. Obtain an independent review of the changes (a fresh subagent or a separate review pass). For each issue found, allow at most **3 automatic fix cycles**; if it still fails after 3 cycles, mark the task `Blocked`, record the evidence and what was tried, and stop rather than looping.
10. **Final Verification** — re-check every MUST requirement against concrete evidence, re-run the relevant checks after the last change, confirm the diff is clean and scoped, remove scratch files, and record the final result. Only then mark the run `completed`.

## Resume protocol

When `/deepwork` starts and one or more runs already exist:

1. Identify the target run from the arguments, or the most recently updated active run. If the choice is genuinely ambiguous and cannot be inferred from the request or repository state, ask one focused question.
2. Read `.deepwork/runs/<RUN_ID>/PROGRESS.md` completely before acting.
3. Inspect the repository and current source: `git status`, `git diff`, recent commits, and the files named in the run. Do not trust the notes blindly — verify every claim against the working tree and tests. If notes and reality disagree, trust reality and record the correction.
4. Continue the run in the same directory. Never create a new run when resuming unless the user explicitly asks to start over. If the run is completed and the user has new related work, ask whether to start a new run or reopen it.

## Multi-subagent orchestration

Use the native subagent tooling when work splits into independent pieces or when a fresh perspective helps. Give each subagent a clear role, scope, inputs, deliverable, and constraints.

- Run independent research, implementation, and review tasks in parallel; sequence work that depends on earlier results.
- Partition write scopes so two subagents never edit the same file concurrently. Prefer one owner per file or directory, and have subagents report patches/findings when in doubt.
- The main agent owns `PROGRESS.md`; subagents must not edit it. The main agent merges findings, updates tasks, and handles the final verification.
- Skip subagents for simple or tightly coupled work where coordination would cost more than it saves.
- Subagents inherit the same rules: no fabricated evidence, no destructive git actions, no writes outside the project, respect permissions and `.gitignore`, and no writing to `PROGRESS.md`.

## Completion criteria

A run is complete only when all MUST requirements are demonstrably satisfied, planned tasks are `Completed` or explicitly dropped with a reason, tests and checks pass after the final change, independent review is resolved or its remaining issues are recorded, scratch files are removed, and `PROGRESS.md` reflects the final verified state with status `completed`. If any MUST requirement cannot be met, set the run to `blocked`, document the exact blocker and evidence, and tell the user clearly what remains.
