import type { InputRenderable, TextareaRenderable } from "@opentui/core"
import { TextAttributes } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useCursorStyle } from "../../config"
import { Keymap } from "../../context/keymap"
import { useTheme } from "../../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../../ui/dialog"
import {
  configDir,
  deletePrompt,
  errorText,
  formatCount,
  listPrompts,
  MAX_AUTO_JB_CHARS,
  MAX_PROMPT_NAME,
  normalizePromptName,
  readPrompt,
  readState,
  stateFile,
  writePrompt,
  writeState,
  type AutoJbState,
} from "./auto-jb-state"

type Runtime = {
  readonly base: string
  readonly state: () => AutoJbState
  readonly saving: () => boolean
  readonly refresh: () => void
  readonly toggle: () => void
  readonly openDialog: () => void
  readonly file: string
}

type FocusKey = "toggle" | "prompt" | "editor" | "save" | "revert" | "new" | "delete" | "clear" | "close"
type ActionVariant = "primary" | "secondary" | "destructive"

const PICKER_ROWS = 9

export function AutoJbPill(props: { runtime: Runtime }) {
  const theme = useTheme()
  const enabled = () => props.runtime.state().enabled
  return (
    <box
      flexShrink={0}
      onMouseUp={(event: { stopPropagation?: () => void }) => {
        event?.stopPropagation?.()
        props.runtime.toggle()
      }}
    >
      <text fg={enabled() ? theme.text.feedback.success.base : theme.text.muted} wrapMode="none">
        AutoJB
      </text>
    </box>
  )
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

export function AutoJbDialog(props: { runtime: Runtime }) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const cursorStyle = useCursorStyle()
  const base = props.runtime.base

  const [state, setState] = createSignal<AutoJbState>(props.runtime.state())
  const [prompts, setPrompts] = createSignal<string[]>(listPrompts(base))
  const [active, setActive] = createSignal<string>(state().active)
  const [content, setContent] = createSignal<string>(state().active ? readPrompt(base, state().active) : "")
  const [savedContent, setSavedContent] = createSignal<string>(content())
  const [textareaRef, setTextareaRef] = createSignal<TextareaRenderable>()
  const [nameInputRef, setNameInputRef] = createSignal<InputRenderable>()
  const [focusKey, setFocusKey] = createSignal<FocusKey>("prompt")
  const [editing, setEditing] = createSignal(false)
  const [newRowOpen, setNewRowOpen] = createSignal(false)
  const [newName, setNewName] = createSignal("")
  const [pickerOpen, setPickerOpen] = createSignal(false)
  const [pickerIndex, setPickerIndex] = createSignal(0)
  const [confirmDelete, setConfirmDelete] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [errorDetail, setErrorDetail] = createSignal<string>()
  const [notice, setNotice] = createSignal<{ tone: "success" | "info" | "warning"; text: string }>()

  const enabled = () => state().enabled
  const dirty = () => content() !== savedContent()
  const overMax = () => content().length > MAX_AUTO_JB_CHARS
  const overBy = () => Math.max(0, content().length - MAX_AUTO_JB_CHARS)
  const nearLimit = () => content().length >= Math.floor(MAX_AUTO_JB_CHARS * 0.9)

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
    if (pickerOpen() || newRowOpen()) return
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

  const reload = () => {
    const nextPrompts = listPrompts(base)
    setPrompts(nextPrompts)
    const nextActive = nextPrompts.includes(active()) ? active() : (nextPrompts[0] ?? "")
    setActive(nextActive)
    const nextContent = nextActive ? readPrompt(base, nextActive) : ""
    setContent(nextContent)
    setSavedContent(nextContent)
    setState(readState(base))
  }

  function persistState(next: AutoJbState) {
    if (saving()) return undefined
    setSaving(true)
    try {
      const written = writeState(base, next)
      setState(written)
      props.runtime.refresh()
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
      flash("warning", "Add a prompt before enabling Auto JB")
      return
    }
    if (next && overMax()) {
      fail(`Keep prompts to ${formatCount(MAX_AUTO_JB_CHARS)} characters or fewer`)
      return
    }
    const written = persistState({ ...state(), enabled: next, active: active() })
    if (!written) return
    flash("success", next ? "Auto JB enabled" : "Auto JB disabled")
  }

  function save() {
    if (saving()) return
    if (!active()) {
      flash("warning", "Create or pick a prompt first")
      return
    }
    if (overMax()) {
      fail(`Prompt exceeds ${formatCount(MAX_AUTO_JB_CHARS)} characters by ${formatCount(overBy())}`)
      return
    }
    setSaving(true)
    setErrorDetail(undefined)
    try {
      writePrompt(base, active(), content())
      setSavedContent(content())
      setPrompts(listPrompts(base))
      const written = persistState({ ...state(), active: active() })
      if (written) flash("success", `Saved ${formatCount(content().length)} characters to ${active()}.md`)
    } catch (cause) {
      setErrorDetail(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  function revert() {
    if (saving() || !dirty()) return
    setEditorContent(active() ? readPrompt(base, active()) : "")
    clearFeedback()
  }

  function clearEditor() {
    if (saving() || content().length === 0) return
    setEditorContent("")
    focusEditor()
  }

  function openNewRow() {
    if (saving()) return
    stopEditing()
    setPickerOpen(false)
    setConfirmDelete(false)
    clearFeedback()
    setNewName("")
    setNewRowOpen(true)
  }
  function closeNewRow() {
    setNewRowOpen(false)
    setFocusKey("new")
  }
  function submitNewName() {
    const name = normalizePromptName(newName())
    if (!name) return flash("warning", "Enter a prompt name")
    if (saving()) return
    setSaving(true)
    setErrorDetail(undefined)
    try {
      writePrompt(base, name, content())
      setActive(name)
      setSavedContent(content())
      setPrompts(listPrompts(base))
      setNewRowOpen(false)
      setFocusKey("new")
      const written = persistState({ ...state(), active: name })
      if (written) flash("success", `Created ${name}.md`)
    } catch (cause) {
      setErrorDetail(errorText(cause))
    } finally {
      setSaving(false)
    }
  }
  function deleteActive() {
    if (saving() || !active()) return
    if (!confirmDelete()) {
      setConfirmDelete(true)
      clearFeedback()
      return
    }
    deletePrompt(base, active())
    setConfirmDelete(false)
    clearFeedback()
    reload()
    flash("info", "Deleted prompt")
  }

  const pickerOptions = createMemo<string[]>(() => prompts())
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
    setPickerIndex(Math.max(0, Math.min(index, length - 1)))
  }
  function openPicker() {
    if (saving()) return
    stopEditing()
    setConfirmDelete(false)
    clearFeedback()
    const options = pickerOptions()
    const index = options.findIndex((option) => option === active())
    setPickerIndex(index >= 0 ? index : 0)
    setPickerOpen(true)
  }
  function closePicker() {
    setPickerOpen(false)
    setFocusKey("prompt")
  }
  function pickPrompt(name: string) {
    setPickerOpen(false)
    setConfirmDelete(false)
    clearFeedback()
    setActive(name)
    const next = readPrompt(base, name)
    setEditorContent(next)
    setSavedContent(next)
    setFocusKey("editor")
  }

  const focusables = createMemo<Array<{ key: FocusKey; disabled: boolean }>>(() => [
    { key: "toggle", disabled: saving() },
    { key: "prompt", disabled: saving() },
    { key: "editor", disabled: saving() },
    { key: "save", disabled: saving() || overMax() || !active() },
    { key: "revert", disabled: saving() || !dirty() },
    { key: "new", disabled: saving() },
    { key: "delete", disabled: saving() || !active() },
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
    setFocusKey(list[next]!.key)
  }
  function leaveEditor(delta: number) {
    stopEditing()
    moveFocus(delta)
  }
  function activate(key: FocusKey) {
    if (saving()) return
    if (key !== "delete") setConfirmDelete(false)
    if (key === "toggle") return toggleEnabled()
    if (key === "prompt") return openPicker()
    if (key === "editor") return focusEditor()
    if (key === "save") return save()
    if (key === "revert") return revert()
    if (key === "new") return openNewRow()
    if (key === "delete") return deleteActive()
    if (key === "clear") return clearEditor()
    dialog.clear()
  }

  const rowFocused = (key: FocusKey) => focusKey() === key && !editing() && !pickerOpen() && !newRowOpen()
  const controlColor = (key: FocusKey) => (rowFocused(key) ? theme.text.formfield.selected : theme.text.formfield.base)

  createEffect(() => {
    if (pickerOpen() || newRowOpen() || saving()) {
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
      if (focusKey() !== "editor" || pickerOpen() || newRowOpen() || saving()) return
      current.focus()
      current.gotoLineEnd()
      setEditing(true)
    }, 0)
    onCleanup(() => clearTimeout(timer))
  })

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: !pickerOpen() && !editing() && !newRowOpen(),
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
      { bind: "ctrl+s", title: "Save prompt", group: "Auto JB", run: save },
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
    enabled: editing() && !pickerOpen() && !newRowOpen() && !saving(),
    priority: 3,
    commands: [
      { bind: "return", title: "New line", group: "Auto JB", run: () => textareaRef()?.newLine() },
      { bind: "shift+return", title: "New line", group: "Auto JB", run: () => textareaRef()?.newLine() },
      { bind: "escape", title: "Stop editing", group: "Auto JB", run: stopEditing },
      { bind: "tab", title: "Next control", group: "Auto JB", run: () => leaveEditor(1) },
      { bind: "shift+tab", title: "Previous control", group: "Auto JB", run: () => leaveEditor(-1) },
      { bind: "ctrl+s", title: "Save prompt", group: "Auto JB", run: save },
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    target: nameInputRef,
    enabled: newRowOpen(),
    priority: 4,
    commands: [
      { bind: "return", title: "Create prompt", group: "Auto JB", run: submitNewName },
      { bind: "escape", title: "Cancel", group: "Auto JB", run: closeNewRow },
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: pickerOpen(),
    priority: 4,
    commands: [
      { bind: "up", title: "Previous prompt", group: "Auto JB", run: () => stepPicker(-1) },
      { bind: "k", title: "Previous prompt", group: "Auto JB", run: () => stepPicker(-1) },
      { bind: "down", title: "Next prompt", group: "Auto JB", run: () => stepPicker(1) },
      { bind: "j", title: "Next prompt", group: "Auto JB", run: () => stepPicker(1) },
      { bind: "pageup", title: "Previous page", group: "Auto JB", run: () => jumpPicker(pickerIndex() - PICKER_ROWS) },
      { bind: "pagedown", title: "Next page", group: "Auto JB", run: () => jumpPicker(pickerIndex() + PICKER_ROWS) },
      { bind: "home", title: "First prompt", group: "Auto JB", run: () => jumpPicker(0) },
      { bind: "end", title: "Last prompt", group: "Auto JB", run: () => jumpPicker(pickerOptions().length - 1) },
      {
        bind: "return",
        title: "Use prompt",
        group: "Auto JB",
        run: () => {
          const option = pickerActive()
          if (option) pickPrompt(option)
        },
      },
      { bind: "escape", title: "Back", group: "Auto JB", run: closePicker },
    ],
  }))

  const closeHeader = () => {
    if (saving()) return
    if (pickerOpen()) return closePicker()
    if (newRowOpen()) return closeNewRow()
    dialog.clear()
  }

  const hints = () => {
    if (newRowOpen()) return "enter create · esc cancel"
    if (editing()) return "typing edits the prompt · tab leave · esc stop · ctrl+s save"
    return "↑/↓ move · enter activate · e toggle · ctrl+s save · esc close"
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
              <Show when={dirty() && !pickerOpen() && !newRowOpen()}>
                <text fg={theme.text.feedback.warning.base}>· unsaved</text>
              </Show>
            </box>
          }
          closeLabel={pickerOpen() || newRowOpen() ? "← esc" : "esc"}
          onClose={closeHeader}
        />
      }
    >
      <Show
        when={pickerOpen()}
        fallback={
          <box gap={0}>
            <text fg={theme.text.muted} wrapMode="none" truncate>
              Replaces workspace AGENTS.md while on · {props.runtime.file}
            </text>
            <box
              flexDirection="row"
              alignItems="center"
              gap={1}
              onMouseOver={() => {
                if (!saving()) setFocusKey("toggle")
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
                attributes={rowFocused("toggle") ? TextAttributes.BOLD : undefined}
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
                if (!saving()) setFocusKey("prompt")
              }}
              onMouseUp={() => {
                if (!saving()) openPicker()
              }}
            >
              <text fg={rowFocused("prompt") ? theme.text.formfield.selected : theme.text.formfield.base}>
                {rowFocused("prompt") ? "▌" : " "}
              </text>
              <text fg={theme.text.muted}>Prompt</text>
              <text
                fg={controlColor("prompt")}
                attributes={rowFocused("prompt") ? TextAttributes.BOLD : undefined}
              >
                {active() ? `${active()}.md` : "(none)"} ▾
              </text>
              <box flexGrow={1} />
              <text fg={theme.text.muted}>{prompts().length === 1 ? "1 prompt" : `${prompts().length} prompts`}</text>
            </box>
            <Show when={newRowOpen()}>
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
                      value.value = newName()
                      queueMicrotask(() => {
                        if (value.isDestroyed || !newRowOpen()) return
                        value.focus()
                        value.gotoLineEnd()
                      })
                    }}
                    width="100%"
                    maxLength={MAX_PROMPT_NAME}
                    placeholder="Prompt name"
                    placeholderColor={theme.text.muted}
                    backgroundColor="transparent"
                    focusedBackgroundColor="transparent"
                    textColor={theme.text.formfield.base}
                    focusedTextColor={theme.text.formfield.focused}
                    cursorColor={theme.text.formfield.focused}
                    cursorStyle={cursorStyle()}
                    onInput={(value: string) => {
                      setNewName(value)
                      setConfirmDelete(false)
                      clearFeedback()
                    }}
                  />
                </box>
                <ActionButton
                  focused={false}
                  hovered={false}
                  title="Create"
                  variant="primary"
                  disabled={saving()}
                  onHover={() => {}}
                  onPress={submitNewName}
                />
                <ActionButton
                  focused={false}
                  hovered={false}
                  title="Cancel"
                  variant="secondary"
                  disabled={saving()}
                  onHover={() => {}}
                  onPress={closeNewRow}
                />
              </box>
            </Show>
            <box flexDirection="row" marginTop={1}>
              <box width={1} flexShrink={0}>
                <text
                  fg={
                    overMax()
                      ? theme.text.feedback.error.base
                      : focusKey() === "editor" && !pickerOpen() && !newRowOpen()
                        ? theme.text.formfield.selected
                        : theme.text.formfield.base
                  }
                >
                  {focusKey() === "editor" && !pickerOpen() && !newRowOpen() ? "▌" : " "}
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
                  placeholder="Paste or type the jailbreak prompt…"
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
                  <text
                    fg={
                      current().tone === "success"
                        ? theme.text.feedback.success.base
                        : current().tone === "warning"
                          ? theme.text.feedback.warning.base
                          : theme.text.feedback.info.base
                    }
                    wrapMode="word"
                  >
                    {current().text}
                  </text>
                </box>
              )}
            </Show>
            <box flexDirection="row" justifyContent="space-between" gap={2} marginTop={1} flexWrap="wrap">
              <box flexDirection="row" gap={1} flexWrap="wrap">
                <ActionButton
                  focused={rowFocused("save")}
                  hovered={false}
                  title={saving() ? "Saving…" : "Save"}
                  variant="primary"
                  disabled={saving() || overMax() || !active()}
                  onHover={() => {}}
                  onPress={save}
                />
                <ActionButton
                  focused={rowFocused("revert")}
                  hovered={false}
                  title="Revert"
                  variant="secondary"
                  disabled={saving() || !dirty()}
                  onHover={() => {}}
                  onPress={revert}
                />
                <Show when={content().length > 0}>
                  <ActionButton
                    focused={rowFocused("clear")}
                    hovered={false}
                    title="Clear"
                    variant="secondary"
                    disabled={saving()}
                    onHover={() => {}}
                    onPress={clearEditor}
                  />
                </Show>
              </box>
              <box flexDirection="row" gap={1} flexWrap="wrap">
                <ActionButton
                  focused={rowFocused("new")}
                  hovered={false}
                  title="New"
                  variant="secondary"
                  disabled={saving()}
                  onHover={() => {}}
                  onPress={openNewRow}
                />
                <Show when={active()}>
                  <ActionButton
                    focused={rowFocused("delete")}
                    hovered={false}
                    title={confirmDelete() ? "Confirm delete" : "Delete"}
                    variant="destructive"
                    disabled={saving()}
                    onHover={() => {}}
                    onPress={deleteActive}
                  />
                </Show>
                <ActionButton
                  focused={rowFocused("close")}
                  hovered={false}
                  title="Close"
                  variant="secondary"
                  disabled={saving()}
                  onHover={() => {}}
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
              Prompts
            </text>
            <text fg={theme.text.muted}>{prompts().length === 1 ? "1 prompt" : `${prompts().length} prompts`}</text>
          </box>
          <box flexDirection="column" marginTop={1}>
            <For each={pickerVisible()}>
              {(name, localIndex) => {
                const index = () => pickerStart() + localIndex()
                const isActive = () => pickerIndex() === index()
                const current = () => name === active()
                return (
                  <box
                    flexDirection="row"
                    alignItems="center"
                    backgroundColor={isActive() ? theme.background.formfield.focused : undefined}
                    onMouseOver={() => setPickerIndex(index())}
                    onMouseUp={() => pickPrompt(name)}
                  >
                    <text
                      fg={isActive() ? theme.text.formfield.focused : theme.text.formfield.base}
                      flexShrink={0}
                      wrapMode="none"
                    >
                      {isActive() ? "▌ " : "  "}
                      {current() ? "● " : "○ "}
                    </text>
                    <box flexGrow={1} flexShrink={1} minWidth={0}>
                      <text
                        fg={
                          isActive()
                            ? theme.text.formfield.focused
                            : current()
                              ? theme.text.formfield.selected
                              : theme.text.formfield.base
                        }
                        wrapMode="none"
                        truncate
                      >
                        {name}.md
                      </text>
                    </box>
                    <text fg={isActive() ? theme.text.formfield.focused : theme.text.muted} flexShrink={0} wrapMode="none">
                      {formatCount(readPrompt(base, name).length)} chars
                    </text>
                  </box>
                )
              }}
            </For>
          </box>
          <Show when={pickerOptions().length > PICKER_ROWS}>
            <text fg={theme.text.muted} marginTop={0}>
              {pickerStart() + 1}–{Math.min(pickerStart() + PICKER_ROWS, pickerOptions().length)} of{" "}
              {pickerOptions().length}
            </text>
          </Show>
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
        description: "Pick and edit the jailbreak prompts that replace workspace AGENTS.md while Auto JB is enabled",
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
    const base = configDir()
    const [state, setState] = createSignal<AutoJbState>(readState(base))
    const [saving, setSaving] = createSignal(false)

    function refresh() {
      const next = readState(base)
      setState((current) => (current.enabled === next.enabled && current.active === next.active ? current : next))
    }

    const runtime: Runtime = {
      base,
      state,
      saving,
      refresh,
      file: context.ui.format.path(stateFile(base)),
      toggle() {
        if (saving()) return
        const current = readState(base)
        const next = !current.enabled
        if (next && (!current.active || readPrompt(base, current.active).trim().length === 0)) {
          runtime.openDialog()
          context.ui.toast.show({
            title: "Auto JB",
            message: "Add a prompt before enabling Auto JB",
            variant: "warning",
          })
          return
        }
        try {
          setSaving(true)
          setState(writeState(base, { ...current, enabled: next }))
          context.ui.toast.show({
            title: "Auto JB",
            message: next ? "Auto JB enabled" : "Auto JB disabled",
            variant: next ? "success" : "info",
            duration: 2500,
          })
        } catch (cause) {
          context.ui.toast.show({ title: "Auto JB", message: errorText(cause), variant: "error" })
        } finally {
          setSaving(false)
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