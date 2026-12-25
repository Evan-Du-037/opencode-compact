import { test, expect } from "bun:test"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/server.ts"
import { estimateTokens } from "../src/tokens.ts"

const running = (reason: "manual" | "auto") => [{ id: "c1", type: "compaction", status: "running", reason }]
const idle = () => [{ id: "i1", type: "idle" }]

async function fixture(options = {}, reply = "摘要") {
  let hook: any
  const generated: any[] = []
  const monitors: AbortSignal[] = []
  const ctx: any = {
    options,
    session: {
      hook: async (_: any, fn: any) => { hook = fn; return { dispose: async () => {} } },
      context: async () => running("auto"),
      wait: (_: any, options: { signal: AbortSignal }) => new Promise<void>(resolve => {
        monitors.push(options.signal)
        options.signal.addEventListener("abort", () => resolve(), { once: true })
      }),
    },
    generate: { text: async (input: any) => { generated.push(input); return { text: reply } } },
  }
  const cleanup = await plugin.setup(ctx)
  const invoke = async (): Promise<{ event: any; error?: any }> => {
    const event: any = { sessionID: "s", model: { providerID: "p", id: "m" }, messages: [{ role: "user", content: "previous checkpoint" }] }
    try { await hook(event) } catch (error) { return { event, error } }
    return { event }
  }
  return { invoke, generated, monitors, cleanup, ctx }
}

test("manual, automatic and background compaction all use the plugin template and the model OpenCode selected", async () => {
  for (const history of [running("manual"), running("auto"), idle()]) {
    const f = await fixture()
    f.ctx.session.context = async () => history
    expect((await f.invoke()).event.result.summary).toBe("摘要")
    expect(f.generated).toHaveLength(1)
    expect(f.generated[0].model).toEqual({ providerID: "p", id: "m" })
    const prompt: string = f.generated[0].prompt
    expect(prompt).toContain("自成一体")
    expect(prompt).toContain("previous checkpoint")
    expect(prompt).not.toContain("用户提示")
    expect(prompt).not.toContain("You MUST use this format")
    await f.cleanup?.()
  }
})

test("reported usage estimates everything sent to and returned by the model", async () => {
  const f = await fixture()
  const { event } = await f.invoke()
  expect(event.result.tokens).toEqual({
    input: estimateTokens(f.generated[0].prompt), output: estimateTokens("摘要"), reasoning: 0, cache: { read: 0, write: 0 },
  })
  await f.cleanup?.()
})

test("empty output and provider failures fail with their reason and leave no result", async () => {
  const blank = await fixture({}, "")
  const first = await blank.invoke()
  expect(first.error.message).toBe("模型返回了空摘要。")
  expect(first.event.result).toBeUndefined()
  const failing = await fixture()
  failing.ctx.generate.text = async () => { throw new Error("provider unavailable") }
  const second = await failing.invoke()
  expect(second.error.message).toBe("provider unavailable")
  expect(second.event.result).toBeUndefined()
})

test("a missing template fails before the model is called", async () => {
  const f = await fixture({ templatePath: "/nonexistent/compact-template.md" })
  expect((await f.invoke()).error.message).toContain("无法读取压缩模板")
  expect(f.generated).toHaveLength(0)
})

test("a custom template path is reread for every compaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "compact-template-test-")), file = join(root, "template.md")
  try {
    await writeFile(file, "自定义模板第一版")
    const f = await fixture({ templatePath: file })
    await f.invoke()
    expect(f.generated[0].prompt).toContain("自定义模板第一版")
    await writeFile(file, "自定义模板第二版")
    await f.invoke()
    expect(f.generated[1].prompt).toContain("自定义模板第二版")
  } finally { await rm(root, { recursive: true, force: true }) }
})

function blocked(f: Awaited<ReturnType<typeof fixture>>) {
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  f.ctx.generate.text = (_: any, options: { signal: AbortSignal }) => new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
    started()
  })
  return ready
}

test("a foreground compaction stops generating when its session goes idle", async () => {
  const f = await fixture()
  const ready = blocked(f)
  const result = f.invoke()
  await ready
  expect(f.monitors).toHaveLength(1)
  f.monitors[0].dispatchEvent(new Event("abort"))
  expect((await result).error.name).toBe("AbortError")
})

test("a background summary neither waits for an idle session nor is cancelled by one", async () => {
  const f = await fixture()
  f.ctx.session.context = async () => idle()
  expect((await f.invoke()).event.result.summary).toBe("摘要")
  expect(f.monitors).toHaveLength(0)
})

test("an unreadable session history still summarizes, without the idle monitor", async () => {
  const f = await fixture()
  f.ctx.session.context = async () => { throw new Error("history unavailable") }
  expect((await f.invoke()).event.result.summary).toBe("摘要")
  expect(f.monitors).toHaveLength(0)
})

test("disposing the plugin cancels in-flight generation", async () => {
  const f = await fixture()
  const ready = blocked(f)
  const result = f.invoke()
  await ready
  await f.cleanup?.()
  expect((await result).error.name).toBe("AbortError")
})
