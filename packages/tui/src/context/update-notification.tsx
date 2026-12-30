import { createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { useConfig } from "../config"
import { createSimpleContext } from "./helper"
import { useLog } from "./log"
import { useStorage } from "./storage"
import { useEvent } from "./event"
import { errorMessage } from "../util/error"
import { useExit } from "./exit"
import { useEpilogue } from "./epilogue"
import { useDialog } from "../ui/dialog"
import { DialogUpdate } from "../component/dialog-update"

type ClientNotice = { readonly type: "available" | "installed"; readonly version: string }
type Notice = ClientNotice & ({ readonly source: "client" } | { readonly source: "server"; readonly remote: boolean })
export type UpdateState =
  | ClientNotice
  | { readonly type: "installing"; readonly version: string }
  | { readonly type: "failed"; readonly message: string }

export type UpdateSource = {
  readonly remote: boolean
  readonly subscribe: (notify: (notice: ClientNotice) => void) => () => void
  readonly check: (
    signal: AbortSignal,
    onInstall: (version: string) => void,
  ) => Promise<ClientNotice | { readonly type: "unavailable"; readonly message: string } | undefined>
  readonly apply: (version: string) => Promise<void>
}

const UPDATE_DIALOG_KEY = "update"

export const { use: useUpdateNotification, provider: UpdateNotificationProvider } = createSimpleContext({
  name: "UpdateNotification",
  init: (props: { updater?: UpdateSource }) => {
    const config = useConfig()
    const event = useEvent()
    const exit = useExit()
    const epilogue = useEpilogue()
    const dialog = useDialog()
    const log = useLog({ component: "update-notification" })
    const [state, setState] = createSignal<UpdateState>()
    const [notification, setNotification] = createSignal<Notice>()
    const [notifications, markNotification] = useStorage().store<{ versions: string[] }>("update-notifications", {
      initial: { versions: [] },
    })
    let offeredVersion: string | undefined
    let restarting = false

    const isUpdateDialogOpen = () => dialog.key === UPDATE_DIALOG_KEY

    const showDialog = () => {
      console.error("[dbg] showDialog", state()?.type, "offered=", offeredVersion, "depth=", dialog.stack.length, "key=", dialog.key)
      if (!props.updater) return
      const current = state()
      // Presenting an installed result marks it offered, so closing it with Later or escape does not reopen it.
      if (current?.type === "installed") offeredVersion = current.version
      const status = current?.type
      dialog.replace(
        () => (
          <DialogUpdate
            check={status === undefined || status === "failed" ? check : undefined}
            state={state}
            skip={dismiss}
            install={install}
            restart={restart}
          />
        ),
        undefined,
        { key: UPDATE_DIALOG_KEY },
      )
    }

    // Keep the home banner in sync when a version that was offered for install finishes installing.
    const noteInstalled = (version: string) => {
      setNotification((current) => {
        if (current?.source === "client" && current.type === "available" && current.version === version)
          return { source: "client", type: "installed", version }
        return current
      })
    }

    // An installed update waits for an explicit Restart or Later. Never interrupt another dialog;
    // the effect below presents the result as soon as the user returns to an empty dialog stack.
    const presentInstalled = (version: string) => {
      console.error("[dbg] presentInstalled", version, "open=", isUpdateDialogOpen(), "depth=", dialog.stack.length)
      epilogue.updatedVersion(version)
      setState({ type: "installed", version })
      if (isUpdateDialogOpen()) offeredVersion = version
    }

    createEffect(() => {
      const current = state()
      const depth = dialog.stack.length
      console.error("[dbg] effect", current?.type, "depth=", depth, "offered=", offeredVersion)
      if (!props.updater || current?.type !== "installed") return
      if (offeredVersion === current.version || depth > 0) return
      offeredVersion = current.version
      showDialog()
    })

    const notify = (notice: Notice) => {
      if (!props.updater) return
      const local = !(notice.source === "server" && notice.remote)
      if (local && notice.type === "installed") {
        presentInstalled(notice.version)
      } else if (local && notice.type === "available") {
        const current = state()
        if (current?.type !== "installing" && current?.type !== "installed") {
          if (current?.type !== "available" || current.version !== notice.version) {
            setState({ type: "available", version: notice.version })
          }
        }
      }
      if (
        notifications.versions.includes(`${notice.source}:${notice.version}`) ||
        (notice.source === "client" && notifications.versions.includes(notice.version))
      )
        return
      setNotification((current) => {
        if (notice.source === "server" && current?.source === "client") return current
        return notice
      })
    }

    const dismiss = () => {
      const current = notification()
      if (!current) return
      setNotification(undefined)
      // Only interactions with the automatic notification update its history.
      void markNotification((draft) => {
        draft.versions = [...draft.versions, `${current.source}:${current.version}`].slice(-100)
      }).catch((error) => log.error("failed to persist update notification", { error }))
    }

    const install = async () => {
      const updater = props.updater
      const current = state()
      if (!updater || !current || current.type !== "available") return
      const version = current.version
      setState({ type: "installing", version })
      await updater.apply(version).then(
        () => {
          console.error("[dbg] apply resolved", version)
          noteInstalled(version)
          presentInstalled(version)
        },
        (error) => {
          console.error("[dbg] apply rejected", error)
          setState({ type: "failed", message: errorMessage(error) })
        },
      )
    }

    const check = async (signal: AbortSignal) => {
      const updater = props.updater
      if (!updater || state()?.type === "installing") return
      const result = await updater
        .check(signal, (version) => {
          if (!signal.aborted) setState({ type: "installing", version })
        })
        .finally(() => {
          if (state()?.type === "installing") setState(undefined)
        })
      if (signal.aborted) return
      if (result?.type === "unavailable") return result.message
      if (result?.type === "installed") {
        noteInstalled(result.version)
        presentInstalled(result.version)
        return
      }
      setState(result)
    }

    const restart = () => {
      if (restarting) return
      const current = state()
      if (current?.type !== "installed") return
      restarting = true
      exit(undefined, { restart: true })
    }

    // Turning auto update on while a version is available installs it right away.
    // Installed updates still wait for the user to choose Restart or Later.
    createEffect(() => {
      if (config.data.update !== "auto") return
      if (state()?.type === "available") void install()
    })

    const open = (origin: "manual" | "notification") => {
      if (!props.updater) return
      const current = notification()
      const known = current && (current.source === "client" || !current.remote) ? current : undefined
      if (origin === "notification" && !known) return
      const active = state()
      // The notification can predate an installation through /update.
      if (known && active?.type !== "installing" && !(active?.type === "installed" && active.version === known.version))
        setState({ type: known.type, version: known.version })
      showDialog()
    }

    onMount(() => {
      if (!props.updater) return
      onCleanup(props.updater.subscribe((notice) => notify({ ...notice, source: "client" })))
    })

    onCleanup(
      event.on("installation.update-available", (event) =>
        notify({
          source: "server",
          remote: props.updater?.remote ?? false,
          type: "available",
          version: event.data.version,
        }),
      ),
    )
    onCleanup(
      event.on("installation.updated", (event) =>
        notify({
          source: "server",
          remote: props.updater?.remote ?? false,
          type: "installed",
          version: event.data.version,
        }),
      ),
    )

    return {
      notification,
      dismiss,
      open: props.updater ? open : undefined,
    }
  },
})
