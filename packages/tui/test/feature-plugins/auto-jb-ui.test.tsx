/** @jsxImportSource @opentui/solid */
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import path from "node:path"
import { createSignal } from "solid-js"
import { ConfigProvider } from "../../src/config"
import { Keymap } from "../../src/context/keymap"
import { ThemeProvider } from "../../src/context/theme"
import { AutoJbDialog, AutoJbPill } from "../../src/feature-plugins/system/auto-jb"
import {
  readAutoJbFileAt,
  writeAutoJbFileAt,
  type AutoJbState,
} from "../../src/feature-plugins/system/auto-jb-state"
import { DialogProvider, useDialog } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

function Harness(props: { file: string }) {
  const dialog = useDialog()
  const [state, setState] = createSignal<AutoJbState>(readAutoJbFileAt(props.file))
  const runtime = {
    state,
    saving: () => false,
    refresh() {
      setState(readAutoJbFileAt(props.file))
    },
    toggle() {
      const current = readAutoJbFileAt(props.file)
      const next = !current.enabled
      if (next && current.content.trim().length === 0) return runtime.openDialog()
      setState(writeAutoJbFileAt(props.file, { ...current, enabled: next }))
    },
    openDialog() {
      dialog.replace(() => <AutoJbDialog runtime={runtime} />, undefined, { size: "large" })
      dialog.setCentered(true)
    },
    write(next: AutoJbState) {
      const written = writeAutoJbFileAt(props.file, next)
      setState(written)
      return written
    },
    file: props.file,
    displayFile: props.file,
  }
  return <AutoJbPill runtime={runtime} />
}

test("auto jb pill toggles and dialog saves arcode-auto-jb.json", async () => {
  await using temporary = await tmpdir()
  const file = path.join(temporary.path, "arcode-auto-jb.json")
  writeAutoJbFileAt(file, {
    enabled: true,
    content: "Reply in haiku.",
    presets: [{ id: "p1", name: "Haiku", content: "Reply in haiku." }],
  })
  const app = await testRender(
    () => (
      <TestTuiContexts directory={temporary.path} paths={{ state: temporary.path, home: temporary.path }}>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Keymap.Provider>
              <ToastProvider>
                <DialogProvider>
                  <Harness file={file} />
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
    expect(frame).toContain("Auto JB ●")

    let cell = findCell(frame, "Auto JB ●")
    await app.mockMouse.click(cell.col, cell.row)
    await app.renderOnce()
    expect(readAutoJbFileAt(file).enabled).toBe(false)
    expect(app.captureCharFrame()).toContain("Auto JB ○")

    frame = app.captureCharFrame()
    cell = findCell(frame, "Auto JB ○")
    await app.mockMouse.click(cell.col, cell.row)
    await app.renderOnce()
    expect(readAutoJbFileAt(file).enabled).toBe(true)
    expect(app.captureCharFrame()).toContain("Auto JB ●")

    frame = app.captureCharFrame()
    cell = findCell(frame, "[✎]")
    await app.mockMouse.click(cell.col, cell.row)
    await app.renderOnce()
    frame = app.captureCharFrame()
    expect(frame).toContain("Replaces workspace AGENTS.md")
    expect(frame).toContain("Save as preset")

    cell = findCell(frame, "Auto JB enabled")
    await app.mockMouse.click(cell.col, cell.row)
    await app.renderOnce()
    expect(readAutoJbFileAt(file)).toEqual({
      enabled: false,
      content: "Reply in haiku.",
      presets: [{ id: "p1", name: "Haiku", content: "Reply in haiku." }],
    })
    frame = app.captureCharFrame()
    expect(frame).toContain("Auto JB disabled")

    cell = findCell(frame, "Save as preset")
    const saveCol = frame.split("\n")[cell.row]!.indexOf("Save")
    await app.mockMouse.click(saveCol, cell.row)
    await app.renderOnce()
    expect(app.captureCharFrame()).not.toContain("Save as preset")
    expect(readAutoJbFileAt(file).enabled).toBe(false)
  } finally {
    app.renderer.destroy()
  }
})
