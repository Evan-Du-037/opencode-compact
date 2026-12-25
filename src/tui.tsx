import { Plugin } from "@opencode/plugin/tui"
import { PLUGIN_ID } from "./core.ts"
import { redoCompact, undoCompact } from "./compact.ts"

/** The terminal part registers only the two rollback commands; compaction itself is native. */
const tui = (api: Plugin.Context) => {
  const inFlight = new Set<string>()
  async function runRollback(action: typeof undoCompact, success: string, message: string) {
    const route = api.ui.router.current()
    if (route.type !== "session") {
      api.ui.toast.show({ title: "请先打开会话", message: "已有会话才能回退或恢复压缩。", variant: "warning" })
      return
    }
    const { sessionID } = route
    const location = api.data.session.get(sessionID)?.location ?? api.location ?? api.data.location.default()
    const draftKey = `${location.directory}\0${sessionID}`
    if (inFlight.has(draftKey) || api.data.session.status(sessionID) !== "idle") {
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

  api.keymap.layer(() => ({ mode: "global", priority: 100, commands: [{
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
  }] }))
}

export default Plugin.define({ id: `${PLUGIN_ID}.tui`, setup: tui })
