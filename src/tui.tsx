/** @jsxImportSource @opentui/solid */
import { createSignal, Show, onMount, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { TextareaRenderable } from "@opentui/core"
import { Plugin } from "@opencode/plugin/tui"
type TuiPluginApi = Plugin.Context
import { spawn } from "node:child_process"
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PLUGIN_ID, type Fields } from "./core.ts"

import { compactSession, redoCompact, undoCompact } from "./compact.ts"
import { clearField, moveBetweenFields } from "./form-editing.ts"
import { CompactProgressView } from "./progress-view.tsx"

const empty: Fields = { instructions: "" }

async function edit(api: TuiPluginApi, fields: Fields) {
  const command = process.env.VISUAL || process.env.EDITOR
  if (!command) throw new Error("未设置 VISUAL 或 EDITOR。可直接在表单填写，或设置 EDITOR='code --wait' 后重新启动。")
  const dir = await mkdtemp(join(tmpdir(), "opencode-compact-editor-")), file = join(dir, "交接要求.md")
  await writeFile(file, fields.instructions, { mode: 0o600 })
  api.renderer.suspend()
  try {
    // The editor command is the user's trusted environment setting. The file is passed as a positional argument.
    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn("/bin/sh", ["-c", `exec ${command} "$1"`, "opencode-compact-editor", file], { stdio: "inherit" })
      child.on("error", reject)
      child.on("exit", code => code === 0 ? resolvePromise() : reject(new Error("编辑器已取消或异常退出，尚未开始压缩。")))
    })
    return { instructions: await readFile(file, "utf8") }
  } finally {
    await rm(dir, { force: true, recursive: true })
    api.renderer.resume(); api.renderer.requestRender()
  }
}

const tui = (api: TuiPluginApi) => {
  const removeProgress = api.ui.slot({ append: "session.composer.top", render: props => <CompactProgressView api={api} sessionID={props.sessionID} /> })
  // Drafts belong to a session and live for this TUI process. Successful compaction consumes them.
  const drafts = new Map<string, Fields>()
  const inFlight = new Set<string>()
  let opened = false

  async function runRollback(action: typeof undoCompact, success: string, message: string) {
    const route = api.ui.router.current()
    if (route.type !== "session") {
      api.ui.toast.show({ title: "请先打开会话", message: "已有会话才能回退或恢复压缩。", variant: "warning" })
      return
    }
    const { sessionID } = route
    const location = api.data.session.get(sessionID)?.location ?? api.location ?? api.data.location.default()
    const draftKey = `${location.directory}\0${sessionID}`
    if (opened || inFlight.has(draftKey) || api.data.session.status(sessionID) !== "idle") {
      api.ui.toast.show({ title: "会话正在运行", message: "请等待当前操作结束。", variant: "warning" })
      return
    }
    inFlight.add(draftKey)
    try {
      await action(api.client, sessionID)
      api.ui.toast.show({ title: success, message, variant: "success" })
    } catch (error) {
      api.ui.toast.show({ title: "压缩回退操作未完成", message: error instanceof Error ? error.message : String(error), variant: "error" })
    } finally {
      inFlight.delete(draftKey)
    }
  }

  api.keymap.layer(() => ({ mode: "global", priority: 100,
    commands: [{ id: "session.compact", palette: true, title: "Compact · 填写交接要求", slash: { name: "compact", aliases: ["summarize"] }, group: "Session", bind: "ctrl+x c", run() {
      const route = api.ui.router.current()
      if (route.type !== "session") { api.ui.toast.show({ title: "请先打开会话", message: "已有会话才能压缩。", variant: "warning" }); return }
      if (opened) return
      const sessionID = route.sessionID
      if (api.data.session.status(sessionID) !== "idle") { api.ui.toast.show({ title: "会话正在运行", message: "请等待本轮结束后再压缩。", variant: "warning" }); return }
      const location = api.data.session.get(sessionID)?.location ?? api.location ?? api.data.location.default()
      const directory = location.directory
      const draftKey = `${directory}\0${sessionID}`
      if (inFlight.has(draftKey)) { api.ui.toast.show({ title: "压缩正在提交", message: "请等待本次压缩完成。", variant: "warning" }); return }
      opened = true
      let submitted = false
      const controller = new AbortController()
      api.ui.dialog.show(() => <Form api={api} controller={controller}
        initial={drafts.get(draftKey) ?? empty} saveDraft={value => drafts.set(draftKey, { ...value })}
        submit={fields => {
          if (submitted) return
          // Read the composer selection at submission, not the session's persisted model.
          const selected = api.ui.model.current()
          const model = selected ? { providerID: selected.providerID, id: selected.modelID, variant: selected.variant } : undefined
          submitted = true
          drafts.set(draftKey, { ...fields })
          inFlight.add(draftKey)
          api.ui.dialog.clear()
          void compactSession({ client: api.client, location, sessionID, fields: { ...fields }, model, signal: controller.signal })
            .then(() => {
              drafts.delete(draftKey)
              api.ui.toast.show({ title: "压缩完成", message: "本次压缩已完成。", variant: "success" })
            })
            .catch(error => api.ui.toast.show({ title: "压缩未完成", message: `${error instanceof Error ? error.message : String(error)} 草稿已保留，可重新打开 /compact。`, variant: "error" }))
            .finally(() => inFlight.delete(draftKey))
        }} />, () => { opened = false; if (!submitted) controller.abort() })
    } }, {
      id: "evan.compact.undo",
      palette: true,
      title: "回退到最近一次压缩前",
      slash: { name: "undo-compact" },
      group: "Session",
      run: () => runRollback(undoCompact, "已回退到压缩前", "发出新消息或再次压缩前，可以用 /redo-compact 恢复。"),
    }, {
      id: "evan.compact.redo",
      palette: true,
      title: "取消压缩回退",
      slash: { name: "redo-compact" },
      group: "Session",
      run: () => runRollback(redoCompact, "已取消压缩回退", "压缩摘要和后续消息已恢复。"),
    }],
  }))
  return removeProgress
}

function Form(props: { api: TuiPluginApi; controller: AbortController; initial: Fields; saveDraft: (fields: Fields) => void; submit: (fields: Fields) => void }) {
  const { api, controller } = props
  const theme = api.theme, dimensions = useTerminalDimensions()
  const [fields, setFields] = createSignal<Fields>({ ...props.initial })
  const [step, setStep] = createSignal<"form" | "editor">("form")
  const [error, setError] = createSignal("")
  const [buttonFocused, setButtonFocused] = createSignal(false)
  let inputs: TextareaRenderable[] = [], focusIndex = 0
  const capture = () => {
    if (step() === "form") setFields({ instructions: inputs[0]?.plainText ?? fields().instructions })
  }
  const focus = (index = focusIndex) => {
    focusIndex = (index + 2) % 2
    setButtonFocused(focusIndex === 1)
    if (buttonFocused()) inputs.forEach(input => input.blur())
    else inputs[focusIndex]?.focus()
  }
  const cancel = () => { capture(); props.saveDraft(fields()); api.ui.dialog.clear() }
  const move = (direction: -1 | 1) => {
    if (step() === "form") {
      focusIndex = moveBetweenFields(inputs, focusIndex, direction, true)
      setButtonFocused(focusIndex === 1)
    }
  }

  async function openEditor() {
    if (step() !== "form") return
    capture(); setStep("editor"); setError("")
    try { setFields(await edit(api, fields())) } catch (e) { setError(String(e)) }
    finally { if (!controller.signal.aborted) { setStep("form"); setTimeout(() => focus(), 10) } }
  }
  const confirm = () => { if (step() === "form") { capture(); props.submit({ ...fields() }) } }

  onMount(() => {
    api.ui.dialog.set({ size: "large", centered: true })
    setTimeout(() => focus(0), 10)
  })
  api.keymap.layer(() => ({ priority: 1000, mode: "modal", commands: [
      { bind: "tab", run: () => { if (step() === "form") focus(focusIndex + 1) } },
      { bind: "shift+tab", run: () => { if (step() === "form") focus(focusIndex - 1) } },
      { bind: "up", run: () => move(-1) }, { bind: "down", run: () => move(1) },
      { bind: "ctrl+c", run: () => { if (step() === "form") clearField(inputs[focusIndex]) } },
      { bind: "ctrl+z", run: () => { if (step() === "form") inputs[focusIndex]?.undo() } },
      { bind: "return", run: () => { if (step() === "form") { if (buttonFocused()) confirm(); else inputs[focusIndex]?.newLine() } } },
      { bind: "ctrl+s", run: confirm }, { bind: "ctrl+return", run: confirm },
      { bind: "escape", run: cancel }, { bind: "ctrl+e", run: () => void openEditor() },
  ] }))
  onCleanup(() => {
    // Read signal state here: child textareas may already have been destroyed by Solid.
    props.saveDraft(fields())
  })

  return <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={dimensions().height < 30 ? 0 : 1}>
    <text fg={theme.text.action.primary.base}><b>Compact · 本次交接要求</b></text>
    <Show when={error()}><text fg={theme.text.feedback.error.base} wrapMode="word">{error()}</text></Show>
    <Show when={step() === "form"}>
      <box gap={0}>
        <box border borderStyle="rounded"
          borderColor={buttonFocused() ? theme.text.muted : theme.text.action.primary.base}
          title=" 本次压缩提示（可留空） " titleColor={theme.text.base} titleAlignment="left"
          paddingLeft={1} paddingRight={1} backgroundColor={theme.background.raised.base}>
          <textarea ref={(ref: TextareaRenderable) => { inputs[0] = ref }} initialValue={fields().instructions}
            height={Math.max(2, Math.min(15, Math.floor(dimensions().height * 0.72 - 10)))}
            placeholder="直接写下本次压缩的要求；留空则使用通用压缩要求。"
            textColor={theme.text.base} focusedTextColor={theme.text.base} placeholderColor={theme.text.muted} cursorColor={theme.text.action.primary.base}
            onContentChange={() => { const input = inputs[0]; if (input) setFields({ instructions: input.plainText }) }}
            onMouseDown={() => { focusIndex = 0; setButtonFocused(false) }} />
        </box>
      </box>
      <text fg={theme.text.muted}>末行 ↓ 到按钮 · Tab 切换 · Ctrl+C 清空 · Ctrl+Z 撤销</text>
      <text fg={theme.text.muted}>Enter 换行/提交 · Ctrl+E 编辑器 · Ctrl+S 确认 · Esc 保存草稿并关闭</text>
      <box flexDirection="row" gap={3}>
        <text fg={theme.text.action.primary.base} onMouseUp={confirm}>{buttonFocused() ? "▶ [ 开始压缩 ]" : "[ 开始压缩 ]"}</text>
      </box>
    </Show>
    <Show when={step() === "editor"}>
      <text fg={theme.text.base}>等待编辑器…</text>
      <text fg={theme.text.muted}>保存退出编辑器后返回表单</text>
    </Show>
  </box>
}

export default Plugin.define({ id: `${PLUGIN_ID}.tui`, setup: tui })
