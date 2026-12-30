import { afterEach, expect, test } from "bun:test"
import { consumeRelaunch, relaunchArgs, relaunchArgv, requestRelaunch } from "../src/util/process"

afterEach(() => {
  consumeRelaunch()
})

test("relaunch requests carry the active session to the CLI teardown", () => {
  expect(consumeRelaunch()).toBeUndefined()
  requestRelaunch("ses_active")
  expect(consumeRelaunch()).toEqual({ sessionID: "ses_active" })
  expect(consumeRelaunch()).toBeUndefined()
  requestRelaunch()
  expect(consumeRelaunch()).toEqual({ sessionID: undefined })
})

test("relaunch arguments replace session selection and drop one-shot prompts", () => {
  expect(relaunchArgs(["-c", "--prompt", "once", "--server", "http://x"], "ses_active")).toEqual([
    "--server",
    "http://x",
    "--session",
    "ses_active",
  ])
  expect(relaunchArgs(["-s", "ses_old", "-p", "once"], "ses_new")).toEqual(["--session", "ses_new"])
  expect(relaunchArgs(["--session=ses_old", "--prompt=once", "--standalone"], "ses_new")).toEqual([
    "--standalone",
    "--session",
    "ses_new",
  ])
  expect(relaunchArgs(["-sold", "-p=once", "--standalone"], "ses_new")).toEqual(["--standalone", "--session", "ses_new"])
  expect(relaunchArgs(["--continue", "-p", "once"], undefined)).toEqual(["--continue"])
  expect(relaunchArgs(["--standalone", "--", "rest"], "ses_new")).toEqual([
    "--standalone",
    "--session",
    "ses_new",
    "--",
    "rest",
  ])
})

test("relaunch argv skips the Bun virtual entrypoint in compiled binaries", () => {
  expect(relaunchArgv(["/opt/opencode"], ["bun", "/$bunfs/root/opencode", "-c"], "ses_active")).toEqual([
    "/opt/opencode",
    "--session",
    "ses_active",
  ])
  expect(relaunchArgv(["C:\\opencode.exe"], ["bun", "B:/~BUN/root/opencode", "-c"], "ses_active")).toEqual([
    "C:\\opencode.exe",
    "--session",
    "ses_active",
  ])
})

test("relaunch argv preserves interpreter commands and native executable arguments", () => {
  expect(
    relaunchArgv(
      ["/usr/bin/bun", "/repo/packages/cli/src/index.ts"],
      ["bun", "/repo/packages/cli/src/index.ts", "-c", "--server", "http://x"],
      "ses_active",
    ),
  ).toEqual(["/usr/bin/bun", "/repo/packages/cli/src/index.ts", "--server", "http://x", "--session", "ses_active"])
  expect(relaunchArgv(["/usr/bin/opencode"], ["/usr/bin/opencode", "-c"], "ses_active")).toEqual([
    "/usr/bin/opencode",
    "--session",
    "ses_active",
  ])
})
