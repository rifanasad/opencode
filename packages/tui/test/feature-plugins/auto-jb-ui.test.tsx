/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { AutoJbDialog, AutoJbPill } from "../../src/feature-plugins/system/auto-jb"
import {
  readState,
  writePrompt,
  writeState,
  type AutoJbState,
} from "../../src/feature-plugins/system/auto-jb-state"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

type HarnessRuntime = {
  base: string
  state: () => AutoJbState
  saving: () => boolean
  refresh: () => void
  toggle: () => void
  openDialog: () => void
  file: string
}

function Harness(props: { base: string; onReady?: (runtime: HarnessRuntime) => void }) {
  const dialog = useDialog()
  const [state, setState] = createSignal<AutoJbState>(readState(props.base))
  const runtime: HarnessRuntime = {
    base: props.base,
    state,
    saving: () => false,
    refresh() {
      setState(readState(props.base))
    },
    toggle() {
      const current = readState(props.base)
      setState(writeState(props.base, { ...current, enabled: !current.enabled }))
    },
    openDialog() {
      dialog.replace(() => <AutoJbDialog runtime={runtime} />, undefined, { size: "large" })
      dialog.setCentered(true)
    },
    file: props.base,
  }
  props.onReady?.(runtime)
  return <AutoJbPill runtime={runtime} />
}

test("auto jb pill toggles and dialog shows the jail prompts", async () => {
  await using temporary = await tmpdir()
  const base = temporary.path
  writePrompt(base, "haiku", "Reply in haiku.")
  writeState(base, { enabled: false, active: "haiku" })

  let runtime: HarnessRuntime | undefined
  const app = await testRender(
    () => (
      <TestTuiContexts directory={base} paths={{ state: base, home: base }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  <Harness
                    base={base}
                    onReady={(value) => {
                      runtime = value
                    }}
                  />
                </DialogProvider>
              </ToastProvider>
            </Keymap.Provider>
          </ThemeProvider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 36, kittyKeyboard: true },
  )

  const findCell = (frame: string, needle: string) => {
    const rows = frame.split("\n")
    const row = rows.findIndex((line) => line.includes(needle))
    expect(row).toBeGreaterThanOrEqual(0)
    return { row, col: rows[row]!.indexOf(needle) }
  }

  try {
    await app.renderOnce()
    let frame = app.captureCharFrame()
    expect(frame).toContain("AutoJB")

    // The pill toggles the on/off switch in the state file.
    let cell = findCell(frame, "AutoJB")
    await app.mockMouse.click(cell.col, cell.row)
    await app.renderOnce()
    expect(readState(base).enabled).toBe(true)

    cell = findCell(app.captureCharFrame(), "AutoJB")
    await app.mockMouse.click(cell.col, cell.row)
    await app.renderOnce()
    expect(readState(base).enabled).toBe(false)

    // The dialog lists the jail prompts and the active one.
    runtime?.openDialog()
    await app.renderOnce()
    frame = app.captureCharFrame()
    expect(frame).toContain("Auto JB")
    expect(frame).toContain("haiku.md")
  } finally {
    app.renderer.destroy()
  }
})