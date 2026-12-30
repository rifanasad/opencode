import { createEffect, createMemo, createResource, createSignal, Match, onCleanup, Show, Switch, untrack } from "solid-js"
import { useConfig } from "../config"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import type { UpdateState } from "../context/update-notification"
import { DialogButtons, DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { Spinner } from "./spinner"

export function DialogUpdate(props: {
  check?: (signal: AbortSignal) => Promise<string | undefined>
  state: () => UpdateState | undefined
  skip: () => void
  install: () => Promise<void>
  restart: () => void
}) {
  const config = useConfig()
  const toast = useToast()
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const [error, setError] = createSignal<string>()
  const [active, setActive] = createSignal(0)
  const [saving, setSaving] = createSignal(false)
  const controller = new AbortController()
  onCleanup(() => controller.abort())

  const autoUpdate = () => config.data.update === "auto"

  dialog.setCentered(true)

  const [check, { refetch }] = createResource(
    () => props.check,
    (check) =>
      check(controller.signal).catch((error) => {
        if (!controller.signal.aborted) setError(errorMessage(error))
        return undefined
      }),
  )
  const toggleAutoUpdate = () => {
    if (saving()) return
    const next = !autoUpdate()
    setSaving(true)
    void config
      .update((draft) => {
        draft.update = next ? "auto" : "notify"
      })
      .then(() => {
        // Enabling auto update installs an available version through the provider's policy effect;
        // otherwise check right away when no result is known yet.
        if (next && props.check && !check.loading && props.state()?.type !== "available") void refetch()
      })
      .catch(toast.error)
      .finally(() => setSaving(false))
  }
  const state = createMemo(() => {
    const message = error()
    if (message) return { type: "check-failed" as const, message }
    const current = props.state()
    // Installing and installed are final for this dialog pass: never let a stale check hide them.
    if (current?.type === "installing" || current?.type === "installed") return current
    if (check.loading) return { type: "checking" as const }
    const unavailable = check()
    if (unavailable) return { type: "unavailable" as const, message: unavailable }
    return current ?? { type: "current" as const }
  })
  const buttons = createMemo(() => {
    const type = state().type
    if (type === "installing") return []
    const confirm =
      type === "available"
        ? { label: "Update", run: props.install }
        : type === "installed"
          ? { label: "Restart", run: props.restart }
          : undefined
    return [
      {
        label: autoUpdate() ? "Auto update: On" : "Auto update: Off",
        run: toggleAutoUpdate,
      },
      {
        label: type === "installed" ? "Later" : "Skip",
        run: () => {
          props.skip()
          dialog.clear()
        },
      },
      ...(confirm ? [confirm] : []),
    ]
  })

  // Only follow the update state, not the toggle label change, so flipping auto update keeps focus on it.
  createEffect(() => {
    state().type
    setActive(Math.max(0, untrack(() => buttons().length) - 1))
  })

  const move = (step: number) => {
    const count = buttons().length
    if (count) setActive((value) => (value + step + count) % count)
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Confirm update action", group: "Dialog", run: () => void buttons()[active()]?.run() },
      { bind: "left", title: "Previous update action", group: "Dialog", run: () => move(-1) },
      { bind: "shift+tab", title: "Previous update action", group: "Dialog", run: () => move(-1) },
      { bind: "right", title: "Next update action", group: "Dialog", run: () => move(1) },
      { bind: "tab", title: "Next update action", group: "Dialog", run: () => move(1) },
    ],
  }))

  return (
    <DialogLayout
      header={
        <DialogHeader
          title={
            state().type === "installing"
              ? "Updating OpenCode"
              : state().type === "available" || state().type === "failed"
                ? "Update available"
                : state().type === "installed"
                  ? "Update installed"
                  : "Update"
          }
        />
      }
      buttons={
        <Show when={buttons().length > 0}>
          <DialogButtons
            buttons={buttons().map((button) => ({ label: button.label, run: () => void button.run() }))}
            active={active()}
            onActive={setActive}
          />
        </Show>
      }
    >
      <Show when={state()} keyed>
        {(current) => (
          <Switch>
            <Match when={current.type === "checking"}>
              <Spinner shimmer={theme.text.base}>Checking for updates…</Spinner>
            </Match>
            <Match when={current.type === "available"}>
              <text fg={theme.text.muted} wrapMode="word">
                {autoUpdate()
                  ? "An update is available. It installs automatically; restart when you're ready."
                  : "An update is available. After installing, use Restart to relaunch with the new version."}
              </text>
            </Match>
            <Match when={current.type === "installing"}>
              <Spinner shimmer={theme.text.base}>
                {current.type === "installing" ? `Installing OpenCode ${current.version}…` : ""}
              </Spinner>
            </Match>
            <Match when={current.type === "installed"}>
              <text fg={theme.text.muted} wrapMode="word">
                {"Update successful! Restart relaunches OpenCode with the new version, or choose Later to keep working."}
              </text>
            </Match>
            <Match when={current.type === "current"}>
              <text fg={theme.text.muted}>OpenCode is already up to date.</text>
            </Match>
            <Match when={current.type === "unavailable"}>
              <text fg={theme.text.muted} wrapMode="word">
                {current.type === "unavailable" ? current.message : ""}
              </text>
            </Match>
            <Match when={current.type === "failed" || current.type === "check-failed"}>
              <text fg={theme.text.feedback.error.base}>
                {current.type === "failed" || current.type === "check-failed" ? current.message : ""}
              </text>
            </Match>
          </Switch>
        )}
      </Show>
      <text fg={theme.text.muted} wrapMode="word">
        {autoUpdate()
          ? "Auto update: new versions install automatically and wait for restart."
          : "Auto update off: new versions wait for you to install them."}
      </text>
    </DialogLayout>
  )
}
