import type { InputRenderable, TextareaRenderable } from "@opentui/core"
import { TextAttributes } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useCursorStyle } from "../../config"
import { Keymap } from "../../context/keymap"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"
import {
  autoJbFile,
  autoJbStatesEqual,
  errorText,
  formatCount,
  MAX_AUTO_JB_CHARS,
  MAX_AUTO_JB_PRESETS,
  MAX_PRESET_NAME,
  planPresetSave,
  readAutoJbFile,
  selectionFor,
  writeAutoJbFile,
  type AutoJbState,
} from "./auto-jb-state"

type ToastVariant = "info" | "success" | "warning" | "error"

type Runtime = {
  readonly state: () => AutoJbState
  readonly saving: () => boolean
  readonly refresh: () => void
  readonly toggle: () => void
  readonly openDialog: () => void
  readonly write: (next: AutoJbState) => AutoJbState
  readonly file: string
  readonly displayFile: string
}

type FocusKey = "toggle" | "preset" | "editor" | "save" | "revert" | "savePreset" | "deletePreset" | "clear" | "close"
type HoverKey = FocusKey | "nameSave" | "nameCancel"
type ActionVariant = "primary" | "secondary" | "destructive"

type PickerOption = { value: string; label: string; content: string; chars: number }

const PICKER_ROWS = 9
const NOTICE_TONE = { success: "success", info: "info", warning: "warning" } as const

function previewText(content: string, limit = 76) {
  const compact = content.replace(/\s+/g, " ").trim()
  if (compact.length <= limit) return compact
  return compact.slice(0, limit - 1) + "…"
}

function ActionButton(props: {
  focused: boolean
  hovered: boolean
  title: string
  variant: ActionVariant
  disabled?: boolean
  onHover: (hovered: boolean) => void
  onPress: () => void
}) {
  const theme = useTheme().surface("dialog")
  const active = () => props.focused && !props.disabled
  const hover = () => props.hovered && !props.disabled
  const background = () => {
    if (active()) return theme.background.action[props.variant].focused
    if (hover()) return theme.background.action[props.variant].hovered
    return undefined
  }
  const foreground = () => {
    if (props.disabled) return theme.text.action[props.variant].disabled
    if (active()) return theme.text.action[props.variant].focused
    if (hover()) return theme.text.action[props.variant].hovered
    return theme.text.action[props.variant].base
  }
  return (
    <box
      paddingLeft={1}
      paddingRight={1}
      flexShrink={0}
      backgroundColor={background()}
      onMouseOver={() => {
        if (!props.disabled) props.onHover(true)
      }}
      onMouseOut={() => props.onHover(false)}
      onMouseUp={() => {
        if (!props.disabled) props.onPress()
      }}
    >
      <text fg={foreground()} attributes={active() ? TextAttributes.BOLD : undefined} wrapMode="none">
        {props.title}
      </text>
    </box>
  )
}

export function AutoJbPill(props: { runtime: Runtime }) {
  const theme = useTheme()
  const [editHovered, setEditHovered] = createSignal(false)
  const enabled = () => props.runtime.state().enabled
  return (
    <box flexShrink={0} flexDirection="row" alignItems="center">
      <box
        flexShrink={0}
        onMouseUp={(event: { stopPropagation?: () => void }) => {
          event?.stopPropagation?.()
          props.runtime.toggle()
        }}
      >
        <text fg={enabled() ? theme.text.feedback.success.base : theme.text.muted} wrapMode="none">
          Auto JB {enabled() ? "●" : "○"}
        </text>
      </box>
      <box
        flexShrink={0}
        onMouseOver={() => setEditHovered(true)}
        onMouseOut={() => setEditHovered(false)}
        onMouseUp={(event: { stopPropagation?: () => void }) => {
          event?.stopPropagation?.()
          props.runtime.openDialog()
        }}
      >
        <text fg={editHovered() ? theme.text.action.secondary.hovered : theme.text.muted} wrapMode="none">
          {" "}
          [✎]
        </text>
      </box>
    </box>
  )
}

export function AutoJbDialog(props: { runtime: Runtime }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const toast = useToast()
  const cursorStyle = useCursorStyle()

  const initial = props.runtime.state()
  const [saved, setSaved] = createSignal<AutoJbState>(initial)
  const [content, setContent] = createSignal(initial.content)
  const [preferredId, setPreferredId] = createSignal<string>()
  const [textareaRef, setTextareaRef] = createSignal<TextareaRenderable>()
  const [nameInputRef, setNameInputRef] = createSignal<InputRenderable>()
  const [focusKey, setFocusKey] = createSignal<FocusKey>("editor")
  const [editing, setEditing] = createSignal(false)
  const [hovered, setHovered] = createSignal<HoverKey>()
  const [pickerOpen, setPickerOpen] = createSignal(false)
  const [pickerIndex, setPickerIndex] = createSignal(0)
  const [nameRowOpen, setNameRowOpen] = createSignal(false)
  const [presetName, setPresetName] = createSignal("")
  const [confirmDelete, setConfirmDelete] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [errorDetail, setErrorDetail] = createSignal<string>()
  const [notice, setNotice] = createSignal<{ tone: "success" | "info" | "warning"; text: string }>()

  const enabled = () => saved().enabled
  const presets = () => saved().presets
  const selection = createMemo(() => selectionFor(content(), presets(), preferredId()))
  const selectedPreset = createMemo(() => {
    const id = selection()
    if (id === "default" || id === "custom") return undefined
    return presets().find((preset) => preset.id === id)
  })
  const customLabel = () => (content() === saved().content ? "Current instructions" : "Unsaved edits")
  const selectedLabel = () => {
    if (selection() === "default") return "Empty (default)"
    if (selection() === "custom") return customLabel()
    return selectedPreset()?.name ?? customLabel()
  }
  const dirty = () => content() !== saved().content
  const overMax = () => content().length > MAX_AUTO_JB_CHARS
  const overBy = () => Math.max(0, content().length - MAX_AUTO_JB_CHARS)
  const nearLimit = () => content().length >= Math.floor(MAX_AUTO_JB_CHARS * 0.9)

  // --- feedback ------------------------------------------------------------

  const clearFeedback = () => {
    setErrorDetail(undefined)
    setNotice(undefined)
  }
  const flash = (tone: "success" | "info" | "warning", text: string) => {
    setErrorDetail(undefined)
    setNotice({ tone, text })
  }
  const fail = (text: string) => {
    setNotice(undefined)
    setErrorDetail(text)
  }
  const noticeColor = (tone: "success" | "info" | "warning") => {
    if (tone === "success") return theme.text.feedback.success.base
    if (tone === "warning") return theme.text.feedback.warning.base
    return theme.text.feedback.info.base
  }

  // --- editor & persistence -------------------------------------------------

  const stopEditing = () => {
    const area = textareaRef()
    if (area && !area.isDestroyed) area.blur()
    setEditing(false)
  }
  const setEditorContent = (value: string) => {
    setContent(value)
    const area = textareaRef()
    if (area && !area.isDestroyed && area.plainText !== value) {
      area.setText(value)
      area.gotoLineEnd()
    }
  }
  const focusEditor = () => {
    if (saving()) return
    setFocusKey("editor")
    if (pickerOpen() || nameRowOpen()) return
    const area = textareaRef()
    if (!area || area.isDestroyed) return
    area.focus()
    area.gotoLineEnd()
    setEditing(true)
  }
  const onEditorChange = () => {
    if (saving()) return
    const area = textareaRef()
    if (!area || area.isDestroyed) return
    const next = area.plainText
    if (next === content()) return
    setContent(next)
    setConfirmDelete(false)
    clearFeedback()
  }

  function persist(next: AutoJbState) {
    if (saving()) return undefined
    setSaving(true)
    try {
      const written = props.runtime.write(next)
      setSaved(written)
      return written
    } catch (cause) {
      fail(errorText(cause))
      return undefined
    } finally {
      setSaving(false)
    }
  }

  function toggleEnabled() {
    if (saving()) return
    const next = !enabled()
    setConfirmDelete(false)
    if (next && content().trim().length === 0) {
      flash("warning", "Add instructions before enabling Auto JB")
      return
    }
    if (next && overMax()) {
      fail(`Keep instructions to ${formatCount(MAX_AUTO_JB_CHARS)} characters or fewer`)
      return
    }
    if (next) {
      const written = persist({ ...saved(), enabled: true, content: content() })
      if (!written) return
      flash("success", "Auto JB enabled with the current instructions")
      return
    }
    const written = persist({ ...saved(), enabled: false })
    if (!written) return
    flash("info", "Auto JB disabled")
  }

  function save() {
    if (saving()) return
    if (overMax()) {
      fail(`Instructions exceed ${formatCount(MAX_AUTO_JB_CHARS)} characters by ${formatCount(overBy())}`)
      return
    }
    const text = content()
    const wasEnabled = enabled()
    const empty = text.trim().length === 0
    setSaving(true)
    setErrorDetail(undefined)
    try {
      const written = props.runtime.write({ enabled: empty ? false : wasEnabled, content: text, presets: presets() })
      setSaved(written)
      dialog.clear()
      if (empty) {
        toast.show({
          title: "Auto JB",
          message: wasEnabled ? "Instructions cleared — Auto JB turned off" : "Instructions cleared",
          variant: wasEnabled ? "warning" : "info",
          duration: 3000,
        })
        return
      }
      toast.show({
        title: "Auto JB",
        message: `Saved ${formatCount(written.content.length)} characters`,
        variant: "success",
        duration: 2500,
      })
    } catch (cause) {
      setErrorDetail(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  function revert() {
    if (saving() || !dirty()) return
    setEditorContent(saved().content)
    setPreferredId(undefined)
    setConfirmDelete(false)
    clearFeedback()
  }

  function clearEditor() {
    if (saving() || content().length === 0) return
    setEditorContent("")
    setPreferredId(undefined)
    setConfirmDelete(false)
    clearFeedback()
    focusEditor()
  }

  // --- instruction set picker -----------------------------------------------

  const pickerOptions = createMemo<PickerOption[]>(() => [
    { value: "default", label: "Empty (default)", content: "", chars: 0 },
    ...presets().map((preset) => ({
      value: preset.id,
      label: preset.name,
      content: preset.content,
      chars: preset.content.length,
    })),
    ...(selection() === "custom"
      ? [
          {
            value: "custom",
            label: content() === saved().content ? "Custom instructions" : "Unsaved edits",
            content: content(),
            chars: content().length,
          },
        ]
      : []),
  ])
  const pickerStart = createMemo(() =>
    Math.min(
      Math.max(0, pickerIndex() - Math.floor(PICKER_ROWS / 2)),
      Math.max(0, pickerOptions().length - PICKER_ROWS),
    ),
  )
  const pickerVisible = createMemo(() => pickerOptions().slice(pickerStart(), pickerStart() + PICKER_ROWS))
  const pickerActive = createMemo(() => pickerOptions()[pickerIndex()])

  function stepPicker(delta: number) {
    const length = pickerOptions().length
    if (length === 0) return
    setPickerIndex((index) => (index + delta + length) % length)
  }
  function jumpPicker(index: number) {
    const length = pickerOptions().length
    if (length === 0) return
    setPickerIndex(Math.max(0, Math.min(length - 1, index)))
  }
  function openPicker() {
    if (saving()) return
    stopEditing()
    setConfirmDelete(false)
    clearFeedback()
    const options = pickerOptions()
    const index = options.findIndex((option) => option.value === selection())
    setPickerIndex(index >= 0 ? index : 0)
    setPickerOpen(true)
  }
  function closePicker() {
    setPickerOpen(false)
    setFocusKey("preset")
  }
  function pickOption(value: string) {
    setPickerOpen(false)
    setConfirmDelete(false)
    clearFeedback()
    if (value === "custom") {
      setFocusKey("editor")
      return
    }
    if (value === "default") {
      setEditorContent("")
      setPreferredId(undefined)
      setFocusKey("editor")
      return
    }
    const preset = presets().find((item) => item.id === value)
    if (!preset) {
      setFocusKey("preset")
      return
    }
    setEditorContent(preset.content)
    setPreferredId(preset.id)
    setFocusKey("editor")
  }

  // --- presets ---------------------------------------------------------------

  function openNameRow() {
    if (saving()) return
    stopEditing()
    setPickerOpen(false)
    setConfirmDelete(false)
    clearFeedback()
    setPresetName(selectedPreset()?.name ?? "")
    setNameRowOpen(true)
  }
  function closeNameRow() {
    setNameRowOpen(false)
    setFocusKey("savePreset")
  }
  function submitPresetName() {
    if (saving()) return
    if (overMax()) {
      fail(`Keep instructions to ${formatCount(MAX_AUTO_JB_CHARS)} characters or fewer`)
      return
    }
    const plan = planPresetSave(presets(), presetName(), content())
    if (!plan.ok) {
      if (plan.error === "empty-name") return flash("warning", "Enter a preset name")
      if (plan.error === "empty-content") return flash("warning", "Add instructions before saving a preset")
      return fail(`Keep presets to ${MAX_AUTO_JB_PRESETS} and instructions to ${formatCount(MAX_AUTO_JB_CHARS)} characters`)
    }
    setSaving(true)
    setErrorDetail(undefined)
    try {
      const written = props.runtime.write({ enabled: enabled(), content: content(), presets: plan.presets })
      setSaved(written)
      setPreferredId(plan.preset.id)
      setNameRowOpen(false)
      setFocusKey("savePreset")
      flash("success", plan.replaced ? `Updated preset “${plan.preset.name}”` : `Saved preset “${plan.preset.name}”`)
    } catch (cause) {
      setErrorDetail(errorText(cause))
    } finally {
      setSaving(false)
    }
  }
  function deletePreset() {
    const preset = selectedPreset()
    if (saving() || !preset) return
    if (!confirmDelete()) {
      setConfirmDelete(true)
      clearFeedback()
      return
    }
    setConfirmDelete(false)
    setSaving(true)
    setErrorDetail(undefined)
    try {
      const written = props.runtime.write({
        enabled: enabled(),
        content: saved().content,
        presets: presets().filter((item) => item.id !== preset.id),
      })
      setSaved(written)
      setPreferredId(undefined)
      setConfirmDelete(false)
      flash("info", `Deleted preset “${preset.name}”`)
    } catch (cause) {
      setErrorDetail(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  // --- focus -----------------------------------------------------------------

  const focusables = createMemo<Array<{ key: FocusKey; disabled: boolean }>>(() => [
    { key: "toggle", disabled: saving() },
    { key: "preset", disabled: saving() },
    { key: "editor", disabled: saving() },
    { key: "save", disabled: saving() || overMax() },
    { key: "revert", disabled: saving() || !dirty() },
    { key: "savePreset", disabled: saving() || overMax() || content().trim().length === 0 },
    { key: "deletePreset", disabled: saving() || !selectedPreset() },
    { key: "clear", disabled: saving() || content().length === 0 },
    { key: "close", disabled: saving() },
  ])
  const enabledFocus = createMemo(() => focusables().filter((item) => !item.disabled))

  function moveFocus(delta: number) {
    const list = enabledFocus()
    if (list.length === 0) return
    const index = list.findIndex((item) => item.key === focusKey())
    const next = index < 0 ? (delta > 0 ? 0 : list.length - 1) : (index + delta + list.length) % list.length
    setConfirmDelete(false)
    setHovered(undefined)
    setFocusKey(list[next]!.key)
  }
  function leaveEditor(delta: number) {
    stopEditing()
    moveFocus(delta)
  }
  function activate(key: FocusKey) {
    if (saving()) return
    if (key !== "deletePreset") setConfirmDelete(false)
    if (key === "toggle") return toggleEnabled()
    if (key === "preset") return openPicker()
    if (key === "editor") return focusEditor()
    if (key === "save") return save()
    if (key === "revert") return revert()
    if (key === "savePreset") return openNameRow()
    if (key === "deletePreset") return deletePreset()
    if (key === "clear") return clearEditor()
    dialog.clear()
  }

  const rowFocused = (key: FocusKey) => focusKey() === key && !editing() && !pickerOpen() && !nameRowOpen()
  const rowHovered = (key: HoverKey) => hovered() === key && !saving()
  const controlColor = (key: FocusKey) =>
    rowFocused(key) || rowHovered(key) ? theme.text.formfield.focused : theme.text.formfield.base

  createEffect(() => {
    if (pickerOpen() || nameRowOpen() || saving()) {
      stopEditing()
      return
    }
    if (focusKey() !== "editor") {
      stopEditing()
      return
    }
    const area = textareaRef()
    if (!area || area.isDestroyed) return
    const timer = setTimeout(() => {
      const current = textareaRef()
      if (!current || current.isDestroyed) return
      if (focusKey() !== "editor" || pickerOpen() || nameRowOpen() || saving()) return
      current.focus()
      current.gotoLineEnd()
      setEditing(true)
    }, 0)
    onCleanup(() => clearTimeout(timer))
  })

  // --- keyboard layers -------------------------------------------------------

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: !pickerOpen() && !editing() && !nameRowOpen(),
    priority: 2,
    commands: [
      { bind: "up", title: "Previous control", group: "Auto JB", run: () => moveFocus(-1) },
      { bind: "down", title: "Next control", group: "Auto JB", run: () => moveFocus(1) },
      { bind: "left", title: "Previous control", group: "Auto JB", run: () => moveFocus(-1) },
      { bind: "right", title: "Next control", group: "Auto JB", run: () => moveFocus(1) },
      { bind: "tab", title: "Next control", group: "Auto JB", run: () => moveFocus(1) },
      { bind: "shift+tab", title: "Previous control", group: "Auto JB", run: () => moveFocus(-1) },
      { bind: "return", title: "Activate control", group: "Auto JB", run: () => activate(focusKey()) },
      { bind: "space", title: "Activate control", group: "Auto JB", run: () => activate(focusKey()) },
      { bind: "e", title: "Toggle Auto JB", group: "Auto JB", run: toggleEnabled },
      { bind: "ctrl+s", title: "Save Auto JB", group: "Auto JB", run: save },
      {
        bind: "escape",
        title: "Close Auto JB",
        group: "Auto JB",
        run: () => {
          if (!saving()) dialog.clear()
        },
      },
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    target: textareaRef,
    enabled: editing() && !pickerOpen() && !nameRowOpen() && !saving(),
    priority: 3,
    commands: [
      {
        bind: "return",
        title: "New line",
        group: "Auto JB",
        run: () => {
          const area = textareaRef()
          if (area && !area.isDestroyed) area.newLine()
        },
      },
      {
        bind: "shift+return",
        title: "New line",
        group: "Auto JB",
        run: () => {
          const area = textareaRef()
          if (area && !area.isDestroyed) area.newLine()
        },
      },
      { bind: "escape", title: "Stop editing", group: "Auto JB", run: stopEditing },
      { bind: "tab", title: "Next control", group: "Auto JB", run: () => leaveEditor(1) },
      { bind: "shift+tab", title: "Previous control", group: "Auto JB", run: () => leaveEditor(-1) },
      { bind: "ctrl+s", title: "Save Auto JB", group: "Auto JB", run: save },
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    target: nameInputRef,
    enabled: nameRowOpen(),
    priority: 4,
    commands: [
      { bind: "return", title: "Save as preset", group: "Auto JB", run: submitPresetName },
      { bind: "escape", title: "Cancel preset", group: "Auto JB", run: closeNameRow },
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: pickerOpen(),
    priority: 4,
    commands: [
      { bind: "up", title: "Previous instruction set", group: "Auto JB", run: () => stepPicker(-1) },
      { bind: "k", title: "Previous instruction set", group: "Auto JB", run: () => stepPicker(-1) },
      { bind: "down", title: "Next instruction set", group: "Auto JB", run: () => stepPicker(1) },
      { bind: "j", title: "Next instruction set", group: "Auto JB", run: () => stepPicker(1) },
      { bind: "pageup", title: "Previous page", group: "Auto JB", run: () => jumpPicker(pickerIndex() - PICKER_ROWS) },
      { bind: "pagedown", title: "Next page", group: "Auto JB", run: () => jumpPicker(pickerIndex() + PICKER_ROWS) },
      { bind: "home", title: "First instruction set", group: "Auto JB", run: () => jumpPicker(0) },
      { bind: "end", title: "Last instruction set", group: "Auto JB", run: () => jumpPicker(pickerOptions().length - 1) },
      {
        bind: "return",
        title: "Use instruction set",
        group: "Auto JB",
        run: () => {
          const option = pickerActive()
          if (option) pickOption(option.value)
        },
      },
      { bind: "escape", title: "Back", group: "Auto JB", run: closePicker },
    ],
  }))

  // --- rendering -------------------------------------------------------------

  const hints = () => {
    if (nameRowOpen()) return "enter save preset · esc cancel · matching name overwrites"
    if (editing()) return "typing edits instructions · tab leave · esc stop editing · ctrl+s save"
    return "↑/↓ move · enter activate · e toggle · ctrl+s save · esc close"
  }

  const closeHeader = () => {
    if (saving()) return
    if (pickerOpen()) return closePicker()
    if (nameRowOpen()) return closeNameRow()
    dialog.clear()
  }

  return (
    <DialogLayout
      header={
        <DialogHeader
          gap={2}
          titleView={
            <box flexDirection="row" gap={1} alignItems="center">
              <text attributes={TextAttributes.BOLD} fg={theme.text.base}>
                Auto JB
              </text>
              <text fg={enabled() ? theme.text.feedback.success.base : theme.text.muted}>
                {enabled() ? "● On" : "○ Off"}
              </text>
              <Show when={dirty() && !pickerOpen() && !nameRowOpen()}>
                <text fg={theme.text.feedback.warning.base}>· unsaved</text>
              </Show>
            </box>
          }
          closeLabel={pickerOpen() || nameRowOpen() ? "← esc" : "esc"}
          onClose={closeHeader}
        />
      }
    >
      <Show
        when={pickerOpen()}
        fallback={
          <box gap={0}>
            <text fg={theme.text.muted} wrapMode="none" truncate>
              Replaces workspace AGENTS.md while on · {props.runtime.displayFile}
            </text>
            <box
              flexDirection="row"
              alignItems="center"
              gap={1}
              onMouseOver={() => {
                if (!saving()) setHovered("toggle")
              }}
              onMouseOut={() => {
                if (hovered() === "toggle") setHovered(undefined)
              }}
              onMouseUp={() => {
                if (!saving()) toggleEnabled()
              }}
            >
              <text fg={rowFocused("toggle") ? theme.text.formfield.selected : theme.text.formfield.base}>
                {rowFocused("toggle") ? "▌" : " "}
              </text>
              <text fg={enabled() ? theme.text.feedback.success.base : theme.text.muted}>{enabled() ? "●" : "○"}</text>
              <text
                fg={controlColor("toggle")}
                attributes={rowFocused("toggle") || rowHovered("toggle") ? TextAttributes.BOLD : undefined}
              >
                Auto JB {enabled() ? "enabled" : "disabled"}
              </text>
              <box flexGrow={1} />
              <text fg={theme.text.muted}>e toggle</text>
            </box>
            <box
              flexDirection="row"
              alignItems="center"
              gap={1}
              onMouseOver={() => {
                if (!saving()) setHovered("preset")
              }}
              onMouseOut={() => {
                if (hovered() === "preset") setHovered(undefined)
              }}
              onMouseUp={() => {
                if (!saving()) openPicker()
              }}
            >
              <text fg={rowFocused("preset") ? theme.text.formfield.selected : theme.text.formfield.base}>
                {rowFocused("preset") ? "▌" : " "}
              </text>
              <text fg={theme.text.muted}>Instruction set</text>
              <text
                fg={controlColor("preset")}
                attributes={rowFocused("preset") || rowHovered("preset") ? TextAttributes.BOLD : undefined}
              >
                {selectedLabel()} ▾
              </text>
              <box flexGrow={1} />
              <text fg={theme.text.muted}>{presets().length === 1 ? "1 saved" : `${presets().length} saved`}</text>
            </box>
            <Show when={nameRowOpen()}>
              <box flexDirection="row" alignItems="center" gap={1} marginTop={1}>
                <text fg={theme.text.muted}>Name</text>
                <box
                  flexGrow={1}
                  flexShrink={1}
                  minWidth={0}
                  backgroundColor={theme.background.formfield.focused}
                  paddingLeft={1}
                  paddingRight={1}
                >
                  <input
                    ref={(value: InputRenderable) => {
                      setNameInputRef(value)
                      value.value = presetName()
                      queueMicrotask(() => {
                        if (value.isDestroyed || !nameRowOpen()) return
                        value.focus()
                        value.gotoLineEnd()
                      })
                    }}
                    width="100%"
                    maxLength={MAX_PRESET_NAME}
                    placeholder="Preset name"
                    placeholderColor={theme.text.muted}
                    backgroundColor="transparent"
                    focusedBackgroundColor="transparent"
                    textColor={theme.text.formfield.base}
                    focusedTextColor={theme.text.formfield.focused}
                    cursorColor={theme.text.formfield.focused}
                    cursorStyle={cursorStyle()}
                    onInput={(value: string) => {
                      setPresetName(value)
                      setConfirmDelete(false)
                      clearFeedback()
                    }}
                  />
                </box>
                <ActionButton
                  focused={false}
                  hovered={hovered() === "nameSave" && !saving()}
                  title="Save preset"
                  variant="primary"
                  disabled={saving() || overMax()}
                  onHover={(value) => setHovered(value ? "nameSave" : undefined)}
                  onPress={submitPresetName}
                />
                <ActionButton
                  focused={false}
                  hovered={hovered() === "nameCancel" && !saving()}
                  title="Cancel"
                  variant="secondary"
                  disabled={saving()}
                  onHover={(value) => setHovered(value ? "nameCancel" : undefined)}
                  onPress={closeNameRow}
                />
              </box>
            </Show>
            <box flexDirection="row" marginTop={1}>
              <box width={1} flexShrink={0}>
                <text
                  fg={
                    overMax()
                      ? theme.text.feedback.error.base
                      : focusKey() === "editor" && !pickerOpen() && !nameRowOpen()
                        ? theme.text.formfield.selected
                        : theme.text.formfield.base
                  }
                >
                  {focusKey() === "editor" && !pickerOpen() && !nameRowOpen() ? "▌" : " "}
                </text>
              </box>
              <box
                flexGrow={1}
                flexShrink={1}
                minWidth={0}
                backgroundColor={theme.background.raised.base}
                paddingLeft={1}
                paddingRight={1}
              >
                <textarea
                  ref={(value: TextareaRenderable) => setTextareaRef(value)}
                  height={6}
                  width="100%"
                  wrapMode="word"
                  initialValue={content()}
                  placeholder="Paste or type Auto JB instructions…"
                  placeholderColor={theme.text.muted}
                  backgroundColor="transparent"
                  focusedBackgroundColor="transparent"
                  textColor={theme.text.formfield.base}
                  focusedTextColor={theme.text.formfield.focused}
                  cursorColor={theme.text.formfield.focused}
                  cursorStyle={cursorStyle()}
                  onContentChange={onEditorChange}
                  onMouseUp={() => {
                    if (!saving()) focusEditor()
                  }}
                />
              </box>
            </box>
            <box flexDirection="row" justifyContent="space-between" gap={2}>
              <box flexDirection="row" gap={1}>
                <text
                  fg={
                    overMax()
                      ? theme.text.feedback.error.base
                      : nearLimit()
                        ? theme.text.feedback.warning.base
                        : theme.text.muted
                  }
                >
                  {formatCount(content().length)} / {formatCount(MAX_AUTO_JB_CHARS)} chars
                </text>
                <Show when={dirty()}>
                  <text fg={theme.text.feedback.warning.base}>· unsaved changes</text>
                </Show>
              </box>
              <Show when={overMax()}>
                <text fg={theme.text.feedback.error.base}>over by {formatCount(overBy())}</text>
              </Show>
            </box>
            <Show when={errorDetail()}>
              {(message) => (
                <box marginTop={1} backgroundColor={theme.background.raised.high} paddingLeft={1} paddingRight={1}>
                  <text fg={theme.text.feedback.error.base} wrapMode="word">
                    {message()}
                  </text>
                </box>
              )}
            </Show>
            <Show when={!errorDetail() && notice()}>
              {(current) => (
                <box marginTop={1}>
                  <text fg={noticeColor(current().tone)} wrapMode="word">
                    {current().text}
                  </text>
                </box>
              )}
            </Show>
            <box flexDirection="row" justifyContent="space-between" gap={2} marginTop={1} flexWrap="wrap">
              <box flexDirection="row" gap={1} flexWrap="wrap">
                <ActionButton
                  focused={rowFocused("save")}
                  hovered={rowHovered("save")}
                  title={saving() ? "Saving…" : "Save"}
                  variant="primary"
                  disabled={saving() || overMax()}
                  onHover={(value) => setHovered(value ? "save" : undefined)}
                  onPress={save}
                />
                <ActionButton
                  focused={rowFocused("revert")}
                  hovered={rowHovered("revert")}
                  title="Revert"
                  variant="secondary"
                  disabled={saving() || !dirty()}
                  onHover={(value) => setHovered(value ? "revert" : undefined)}
                  onPress={revert}
                />
                <Show when={content().length > 0}>
                  <ActionButton
                    focused={rowFocused("clear")}
                    hovered={rowHovered("clear")}
                    title="Clear"
                    variant="secondary"
                    disabled={saving()}
                    onHover={(value) => setHovered(value ? "clear" : undefined)}
                    onPress={clearEditor}
                  />
                </Show>
              </box>
              <box flexDirection="row" gap={1} flexWrap="wrap">
                <ActionButton
                  focused={rowFocused("savePreset")}
                  hovered={rowHovered("savePreset")}
                  title="Save as preset"
                  variant="secondary"
                  disabled={saving() || overMax() || content().trim().length === 0}
                  onHover={(value) => setHovered(value ? "savePreset" : undefined)}
                  onPress={openNameRow}
                />
                <Show when={selectedPreset()}>
                  <ActionButton
                    focused={rowFocused("deletePreset")}
                    hovered={rowHovered("deletePreset")}
                    title={confirmDelete() ? "Confirm delete" : "Delete preset"}
                    variant="destructive"
                    disabled={saving()}
                    onHover={(value) => setHovered(value ? "deletePreset" : undefined)}
                    onPress={deletePreset}
                  />
                </Show>
                <ActionButton
                  focused={rowFocused("close")}
                  hovered={rowHovered("close")}
                  title="Close"
                  variant="secondary"
                  disabled={saving()}
                  onHover={(value) => setHovered(value ? "close" : undefined)}
                  onPress={() => dialog.clear()}
                />
              </box>
            </box>
            <text fg={theme.text.muted} wrapMode="none" truncate>
              {hints()}
            </text>
          </box>
        }
      >
        <box gap={0}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
              Instruction set
            </text>
            <text fg={theme.text.muted}>{presets().length === 1 ? "1 preset" : `${presets().length} presets`}</text>
          </box>
          <box flexDirection="column" marginTop={1}>
            <For each={pickerVisible()}>
              {(option, localIndex) => {
                const index = () => pickerStart() + localIndex()
                const active = () => pickerIndex() === index()
                const current = () => option.value === selection()
                return (
                  <box
                    flexDirection="row"
                    alignItems="center"
                    backgroundColor={active() ? theme.background.formfield.focused : undefined}
                    onMouseOver={() => setPickerIndex(index())}
                    onMouseUp={() => pickOption(option.value)}
                  >
                    <text
                      fg={active() ? theme.text.formfield.focused : theme.text.formfield.base}
                      flexShrink={0}
                      wrapMode="none"
                    >
                      {active() ? "▌ " : "  "}
                      {current() ? "● " : "○ "}
                    </text>
                    <box flexGrow={1} flexShrink={1} minWidth={0}>
                      <text
                        fg={
                          active()
                            ? theme.text.formfield.focused
                            : current()
                              ? theme.text.formfield.selected
                              : theme.text.formfield.base
                        }
                        wrapMode="none"
                        truncate
                      >
                        {option.label}
                      </text>
                    </box>
                    <text
                      fg={active() ? theme.text.formfield.focused : theme.text.muted}
                      flexShrink={0}
                      wrapMode="none"
                    >
                      {option.value === "default" ? "empty" : `${formatCount(option.chars)} chars`}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>
          <Show when={pickerOptions().length > PICKER_ROWS}>
            <text fg={theme.text.muted} marginTop={0}>
              {pickerStart() + 1}–{Math.min(pickerStart() + PICKER_ROWS, pickerOptions().length)} of {pickerOptions().length}
            </text>
          </Show>
          <box
            marginTop={1}
            backgroundColor={theme.background.raised.base}
            paddingLeft={1}
            paddingRight={1}
            paddingTop={1}
            paddingBottom={1}
          >
            <text fg={theme.text.muted}>Preview</text>
            <Show
              when={pickerActive()?.content.trim()}
              fallback={<text fg={theme.text.muted}>(no instructions — workspace instructions stay active)</text>}
            >
              <text fg={theme.text.base} wrapMode="none" truncate>
                {previewText(pickerActive()?.content ?? "")}
              </text>
            </Show>
          </box>
          <text fg={theme.text.muted} marginTop={1} wrapMode="none" truncate>
            ↑/↓ move · enter use · esc back
          </text>
        </box>
      </Show>
    </DialogLayout>
  )
}

function AutoJbApp(props: { context: Plugin.Context; runtime: Runtime }) {
  onMount(() => {
    props.runtime.refresh()
    const timer = setInterval(() => props.runtime.refresh(), 500)
    onCleanup(() => clearInterval(timer))
  })
  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "opencode.autojb",
        title: "Auto JB",
        description: "Edit the instructions that replace workspace AGENTS.md while Auto JB is enabled",
        group: "System",
        palette: true,
        slash: { name: "autojb", aliases: ["jailbreak", "bypass"] },
        run: () => props.runtime.openDialog(),
      },
    ],
  }))
  return null
}

export default Plugin.define({
  id: "opencode.autojb",
  setup(context) {
    const [state, setState] = createSignal<AutoJbState>(readAutoJbFile())
    const [saving, setSaving] = createSignal(false)

    function refresh() {
      const next = readAutoJbFile()
      if (!autoJbStatesEqual(next, state())) setState(next)
    }
    function write(next: AutoJbState) {
      if (saving()) throw new Error("Auto JB is already saving")
      setSaving(true)
      try {
        const written = writeAutoJbFile(next)
        setState(written)
        return written
      } finally {
        setSaving(false)
      }
    }

    const runtime: Runtime = {
      state,
      saving,
      refresh,
      write,
      file: autoJbFile(),
      displayFile: context.ui.format.path(autoJbFile()),
      toggle() {
        if (saving()) return
        const current = readAutoJbFile()
        const next = !current.enabled
        if (next && current.content.trim().length === 0) {
          runtime.openDialog()
          context.ui.toast.show({
            title: "Auto JB",
            message: "Add instructions before enabling Auto JB",
            variant: "warning",
          })
          return
        }
        try {
          const written = writeAutoJbFile({ ...current, enabled: next })
          setState(written)
          context.ui.toast.show({
            title: "Auto JB",
            message: next ? "Auto JB enabled" : "Auto JB disabled",
            variant: next ? "success" : "info",
            duration: 2500,
          })
        } catch (cause) {
          context.ui.toast.show({ title: "Auto JB", message: errorText(cause), variant: "error" })
        }
      },
      openDialog() {
        refresh()
        context.ui.dialog.show(
          () => <AutoJbDialog runtime={runtime} />,
          () => refresh(),
        )
        context.ui.dialog.set({ size: "large", centered: true })
      },
    }

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => <AutoJbPill runtime={runtime} />,
    })
    context.ui.slot({
      append: "home.footer.status",
      render: () => <AutoJbPill runtime={runtime} />,
    })
    context.ui.slot({
      append: "app",
      render: () => <AutoJbApp context={context} runtime={runtime} />,
    })
  },
})
