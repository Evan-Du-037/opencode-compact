import { Plugin } from "@opencode/plugin"
import { PLUGIN_ID } from "./core.ts"
import { compactionPrompt } from "./prompt.ts"
import { summarizeHistory } from "./summary.ts"

/**
 * Every compaction, from any client and whether manual or automatic, is summarized here with the
 * plugin's template. Setting `result` makes OpenCode skip its own model request.
 */
export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const templatePath = typeof ctx.options.templatePath === "string" ? ctx.options.templatePath : undefined
    const running = new Set<AbortController>()
    const hook = await ctx.session.hook("compaction", async request => {
      const controller = new AbortController()
      running.add(controller)
      // A foreground compaction ends when its session next goes idle, normally because the runner
      // was stopped, and its summary must stop with it. Background precomputation starts on an idle
      // session and opens no record, so waiting there would cancel it at once. If the history cannot
      // be read, summarize without the monitor rather than fail the compaction.
      const foreground = await ctx.session.context({ sessionID: request.sessionID }).then(history => {
        const latest = history.findLast(message => message.type === "idle" || message.type === "compaction")
        return latest?.type === "compaction" && latest.status === "running"
      }, () => false)
      const monitor = foreground ? new AbortController() : undefined
      if (monitor) {
        void ctx.session.wait({ sessionID: request.sessionID }, { signal: monitor.signal })
          .then(() => { if (!monitor.signal.aborted) controller.abort() })
          .catch(() => {})
      }
      try {
        const prompt = await compactionPrompt(templatePath)
        const { summary, tokens } = await summarizeHistory({
          prompt, messages: request.messages, signal: controller.signal,
          generate: async (prompt, signal) => (await ctx.generate.text({ model: request.model, prompt }, { signal })).text,
        })
        request.result = { summary, tokens }
      } finally {
        monitor?.abort()
        controller.abort()
        running.delete(controller)
      }
    })
    return async () => { for (const controller of running) controller.abort(); await hook.dispose() }
  },
})
