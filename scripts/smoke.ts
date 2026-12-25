import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createServer } from "node:http"
import { OpenCode } from "@opencode/client"
import { redoCompact, undoCompact } from "../src/compact.ts"
import { MAX_RETRIES } from "../src/retry.ts"
import { estimateTokens } from "../src/tokens.ts"

// Every manual compaction below goes through the public session API, the same path as /compact in the
// terminal, the desktop app and other clients. Only a local fixture is contacted; neither real
// conversations nor credentials are used.
const argv = process.argv
const root = await mkdtemp(join(tmpdir(), "compact-v2-"))
const directory = join(root, "project"), configDir = join(root, "config/opencode")
await mkdir(directory, { recursive: true }); await mkdir(configDir, { recursive: true })
const requests: any[] = []
const requestPaths: string[] = []
const backgroundTest = argv.includes("--background")
const auto = argv.includes("--auto") || backgroundTest
const overflow = argv.includes("--overflow")
const overflowFail = argv.includes("--overflow-fail")
const disconnect = argv.includes("--disconnect")
const disconnectAlways = argv.includes("--disconnect-always")
const disconnectCancel = argv.includes("--disconnect-cancel")
const undoTest = argv.includes("--undo")
const compactionModel = argv.includes("--compaction-model")
const providerErrors = argv.includes("--provider-errors")
const serverErrors = argv.includes("--server-error")
const rateLimit = argv.includes("--rate-limit")
const interrupt = argv.includes("--interrupt")
const slow = argv.includes("--slow") || interrupt
const hold = argv.includes("--hold") || argv.includes("--hold-native")
let rejectAll = argv.includes("--fail")
let releaseGate!: () => void
const gate = new Promise<void>(resolve => { releaseGate = resolve })
const summaryText = "测试摘要：GC 在 free_blocks < 7 时触发；下一步检查写放大。"
const fragmentText = JSON.stringify({ summary: "GC 中间事实，下一步检查写放大。", quotes: [] })
const attemptOf = new Map<string, number>()
let disconnectPrompt: string | undefined
let resetCount = 0
let fragments = 0
let aborted = 0
// How five providers word a refusal of a request that is too large to take. OpenCode reads each as too large and
// resends less; the plugin must read them the same way.
const PROVIDER_REJECTIONS: Record<string, [number, object]> = {
  zhipu: [400, { error: { code: "1261", message: "Prompt 超长" } }],
  "openai-responses": [400, { error: { message: "Your input exceeds the context window of this model. Please adjust your input and try again.", type: "invalid_request_error", code: null } }],
  anthropic: [400, { type: "error", error: { type: "request_too_large", message: "input length and `max_tokens` exceed context limit: 210000 + 32000 > 200000" } }],
  gemini: [400, { error: { code: 400, message: "The input token count exceeds the maximum number of tokens allowed (1000000 vs 65536).", status: "INVALID_ARGUMENT" } }],
  "payload-too-large": [413, { error: { message: "Request entity too large" } }],
}
const providerHits: string[] = []
let serverFaults = 0
let rateLimited = 0

const sse = (id: string, text: string, usage: object) => [
  { id, object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
  { id, object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage },
].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n"

/** A stream that answers after `delay` ms, and notes when the client gives up before that. */
function delayed(id: string, text: string, usage: object, delay: number) {
  const encoder = new TextEncoder()
  let timer: ReturnType<typeof setTimeout> | undefined
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      timer = setTimeout(() => { controller.enqueue(encoder.encode(sse(id, text, usage))); controller.close() }, delay)
    },
    cancel() { clearTimeout(timer); aborted++ },
  })
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.json() as any
  const serialized = JSON.stringify(body)
  requests.push(body)
  requestPaths.push(new URL(req.url).pathname)
  const compact = serialized.includes("会话压缩指南")
  const promptTokens = backgroundTest ? (requests.filter(r => !JSON.stringify(r).includes("会话压缩指南")).length === 1 ? 200 : 80000) : auto ? 31000 : 200
  const usage = { prompt_tokens: promptTokens, completion_tokens: 30, total_tokens: promptTokens + 30 }
  if (backgroundTest && compact) await gate
  const prompt = (body.messages ?? []).map((m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((p: any) => p.text ?? "").join("\n")).join("\n")
  // Only the whole-history request carries the history tag; the split and merge requests that follow are answered.
  const variant = providerErrors && compact && prompt.includes("<conversation-history>") ? prompt.match(/变体=([\w-]+)/)?.[1] : undefined
  if (variant) { providerHits.push(variant); const [status, payload] = PROVIDER_REJECTIONS[variant]!; return Response.json(payload, { status }) }
  if (serverErrors && compact && serverFaults < 2) { serverFaults++; return Response.json({ error: { message: "internal server error" } }, { status: 500 }) }
  if (rateLimit && compact && rateLimited < 6) { rateLimited++; return Response.json({ error: { message: "Rate limit reached", type: "rate_limit_error" } }, { status: 429, headers: { "retry-after": "1" } }) }
  if (overflow && compact && prompt.length > 7000) return Response.json({ error: { code: "context_length_exceeded", message: "context_length_exceeded: Your input exceeds the context window of this model." } }, { status: 400 })
  const fragment = compact && prompt.includes("[compact-stage: fragment]")
  if (disconnect && compact) {
    const attempts = (attemptOf.get(prompt) ?? 0) + 1
    attemptOf.set(prompt, attempts)
    // For chunk recovery, first complete one fragment, then break the next one.
    if (disconnectPrompt === undefined && (!overflow || (fragment && fragments >= 1))) disconnectPrompt = prompt
    if (prompt === disconnectPrompt && (disconnectAlways || attempts === 1)) {
      resetCount++
      return new Response("", { headers: { "x-fixture-reset": "true" } })
    }
  }
  if (fragment && ++fragments === 2 && overflowFail) return Response.json({ error: { message: "fixture chunk failure" } }, { status: 400 })
  if (compact && rejectAll) return Response.json({ error: { message: "fixture generation rejected" } }, { status: 400 })
  const id = `chatcmpl-${Date.now()}`
  if (!body.stream) return Response.json({ id, object: "chat.completion", created: 1, model: "test", choices: [{ index: 0, message: { role: "assistant", content: fragment ? fragmentText : compact ? summaryText : "## Objective\n验证 GC 原文 A  B 中文🙂。" }, finish_reason: "stop" }], usage })
  if (slow && compact) return delayed(id, fragment ? fragmentText : summaryText, usage, 8000)
  return new Response(sse(id, fragment ? fragmentText : compact ? summaryText : "## Objective\n验证 GC 原文 A  B 中文🙂。", usage), { headers: { "content-type": "text/event-stream" } })
} })
// A real truncated HTTP/SSE response exercises OpenCode's transport error mapping.
const proxy = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const response = await fetch(`http://127.0.0.1:${model.port}${req.url}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: Buffer.concat(chunks),
    })
    if (response.headers.has("x-fixture-reset")) {
      res.writeHead(200, { "content-type": "text/event-stream", "connection": "close" })
      res.write(`data: ${JSON.stringify({ id: "fixture-reset", object: "chat.completion.chunk", model: "test", choices: [{ index: 0, delta: { role: "assistant", content: "INCOMPLETE_FIXTURE_OUTPUT" }, finish_reason: null }] })}\n\n`)
      setTimeout(() => res.destroy(), 100)
      return
    }
    res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" })
    res.end(Buffer.from(await response.arrayBuffer()))
  } catch { res.destroy() }
})
if (disconnect) await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve))
const providerPort = disconnect ? (proxy.address() as { port: number }).port : model.port
await writeFile(join(configDir, "opencode.json"), JSON.stringify({
  model: "mock/test", plugins: [{ package: pathToFileURL(resolve(".")).href }],
  // Like the native command, the summary uses the compaction agent's model when one is configured.
  ...(compactionModel ? { agent: { compaction: { model: "selected/replacement" } } } : {}),
  compaction: { auto, background: backgroundTest, keep: { tokens: 0 } },
  providers: {
    mock: { name: "Local fixture", package: "@ai-sdk/openai-compatible", settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "local-test" }, models: { test: { name: "Local fixture", ...(backgroundTest ? { variants: [{ id: "fixture" }] } : {}), limit: { context: auto && !backgroundTest ? 32000 : 128000, output: 2048 } } } },
    selected: { name: "Selected fixture", package: "@ai-sdk/openai-compatible", settings: { baseURL: `http://127.0.0.1:${providerPort}/selected/v1`, apiKey: "local-test" }, models: { replacement: { name: "Selected fixture", limit: { context: 128000, output: 2048 } } } },
  },
}))
const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), OPENCODE_CONFIG_DIR: configDir, OPENCODE_TEST_HOME: root, OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_DISABLE_AUTOUPDATE: "true" }
const child = Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", "0", "--print-logs"], { cwd: directory, env, stdout: "pipe", stderr: "pipe" })
let logs = ""
for (const stream of [child.stdout, child.stderr]) void (async () => { for await (const chunk of stream) { logs += new TextDecoder().decode(chunk); await writeFile(join(root, "server.log"), logs) } })()
async function until<T>(f: () => Promise<T | undefined>, ms = 60000): Promise<T> { const deadline = Date.now() + ms; while (Date.now() < deadline) { const v = await f(); if (v !== undefined) return v; await Bun.sleep(100) } throw new Error(logs.slice(-7000)) }
function assert(v: unknown, msg: string): asserts v { if (!v) throw new Error(msg) }
console.log("FIXTURE", root)
let keep = hold
try {
  const url = await until(async () => logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0])
  const client = OpenCode.make({ baseUrl: url, headers: { authorization: `Basic ${Buffer.from(`opencode:${logs.match(/server password (\S+)/)?.[1]}`).toString("base64")}` } })
  console.log("SERVER", url)

  await until(async () => { const p = await client.plugin.list({ location: { directory } }); if (p.data.some(p => p.id === "evan.compact" || p.state.status === "failed")) { console.log("PLUGIN", JSON.stringify(p.data.filter(p => p.id === "evan.compact"))); return p } })
  const session = await client.session.create({ title: "Compact v2 smoke", location: { directory } })
  await client.session.switchModel({ sessionID: session.id, model: { providerID: "mock", id: "test", ...(backgroundTest ? { variant: "fixture" } : {}) } })
  const info = () => client.session.get({ sessionID: session.id })
  const context = () => client.session.context({ sessionID: session.id })
  const conversation = async () => (await context()).filter(message => message.type !== "idle")
  const compactions = async (): Promise<any[]> => (await context()).filter(message => message.type === "compaction")
  const record = async (): Promise<any> => (await compactions())[0]
  const custom = (from = 0) => requests.slice(from).filter(r => JSON.stringify(r).includes("会话压缩指南"))
  const promptText = (r: any) => (r.messages ?? []).map((m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((p: any) => p.text ?? "").join("\n")).join("\n")
  const say = async (text: string) => { await client.session.prompt({ sessionID: session.id, text }); await client.session.wait({ sessionID: session.id }) }
  const compactNow = async () => { await client.session.compact({ sessionID: session.id }); await client.session.wait({ sessionID: session.id }) }
  const noNative = () => assert(!requests.some(r => JSON.stringify(r).includes("You MUST use this format")), "The native summary template was used")
  const original = async () => assert((await conversation()).some(m => m.type === "user" && m.text.includes("讨论 GC")), "Original history was lost")

  await say("讨论 GC 触发条件，原文 A  B 中文🙂。" + (overflow ? "历史事实 ABC 中文🙂。".repeat(1200) : ""))

  if (undoTest) {
    await compactNow()
    const checkpoint = await record()
    assert(checkpoint?.status === "completed" && checkpoint.summary.includes("测试摘要"), "Missing completed checkpoint")
    await say("压缩后的旧消息。")
    const latest = await conversation()
    await undoCompact(client, session.id)
    assert((await info()).revert?.messageID === checkpoint.id, "Rollback did not stage the checkpoint boundary")
    await redoCompact(client, session.id)
    assert(!(await info()).revert, "Redo left the rollback staged")
    assert(JSON.stringify(await conversation()) === JSON.stringify(latest), "Redo did not restore the exact conversation")
    await undoCompact(client, session.id)
    await say("从压缩前继续的新消息。")
    const restored = await conversation()
    assert(!restored.some(m => m.id === checkpoint.id), "Branch still contains the removed checkpoint")
    assert(!restored.some(m => m.type === "user" && m.text.includes("压缩后的旧消息")), "Branch still contains the message after the checkpoint")
    const lastRequest = JSON.stringify(requests.at(-1))
    assert(lastRequest.includes("讨论 GC") && lastRequest.includes("从压缩前继续") && !lastRequest.includes("压缩后的旧消息"), "The model did not receive the rolled back history")
    await redoCompact(client, session.id).then(() => { throw new Error("Redo unexpectedly succeeded after a new message") }, error => assert(String(error).includes("没有可恢复的压缩回退"), String(error)))
    assert(JSON.stringify(await conversation()) === JSON.stringify(restored), "Refused redo changed the conversation")
    console.log("PASS rollback, redo, and committing the rollback on a new prompt")
  } else if (interrupt) {
    const work = auto
      ? client.session.prompt({ sessionID: session.id, text: "触发自动压缩。" }).then(() => client.session.wait({ sessionID: session.id })).catch(error => error)
      : client.session.compact({ sessionID: session.id }).then(() => client.session.wait({ sessionID: session.id }), error => error)
    await until(async () => requests.some(r => JSON.stringify(r).includes("会话压缩指南")) ? true : undefined)
    await Bun.sleep(300)
    await client.session.interrupt({ sessionID: session.id })
    await until(async () => aborted ? true : undefined, 6000)
    await work
    await original()
    assert(aborted === 1, "An interrupted compaction kept generating its summary")
    assert(!(await context()).some(m => m.type === "compaction" && m.status === "completed"), "An interrupted compaction was completed")
    console.log("PASS interrupting", auto ? "automatic" : "manual", "compaction stops the summary request")
  } else if (backgroundTest) {
    await say("继续讨论，验证后台摘要。")
    await say("在下一轮边界检查后台摘要。")
    await until(async () => requests.some(r => JSON.stringify(r).includes("会话压缩指南")) ? true : undefined)
    assert(!(await context()).some(m => m.type === "compaction"), "Background precomputation opened a compaction record")
    // A new turn must not wait for the background summary that is still blocked.
    const count = requests.length
    await say("后台摘要生成期间的新消息。")
    assert(requests.length > count, "A new turn waited for the background summary")
    releaseGate()
    await Bun.sleep(500)
    assert(!(await context()).some(m => m.type === "compaction"), "Background precomputation opened a compaction record")
    noNative()
    console.log("PASS background summary uses the plugin template, opens no record and does not block a new turn")
  } else if (disconnect) {
    const work = auto
      ? client.session.prompt({ sessionID: session.id, text: "触发自动压缩。" }).then(() => client.session.wait({ sessionID: session.id }), error => error)
      : client.session.compact({ sessionID: session.id }).then(() => client.session.wait({ sessionID: session.id }), error => error)
    await until(async () => resetCount === 1 ? true : undefined)
    if (disconnectCancel) await client.session.interrupt({ sessionID: session.id })
    const error = await work
    const history = await context()
    const completed = (await compactions()).filter(m => m.status === "completed")
    const mine = custom()
    assert(mine.length > 0 && mine.every(r => r.model === "test"), "Retry changed the model")
    assert(mine.every(r => !JSON.stringify(r).includes("用户提示")), "The removed prompt section leaked")
    assert(disconnectPrompt !== undefined, "The fixture never reset a response")
    if (disconnectAlways || disconnectCancel) {
      assert(completed.length === 0, "A partial response became a successful checkpoint")
      await original()
      if (disconnectCancel) {
        await Bun.sleep(2300)
        assert(resetCount === 1, "Sent another request after cancellation")
      } else {
        assert(resetCount === MAX_RETRIES + 1 && attemptOf.get(disconnectPrompt) === MAX_RETRIES + 1, `Persistent failure exceeded the retry bound: ${resetCount}`)
        if (!auto) assert(String((await record())?.error?.message).length > 0, "Missing failure reason on the compaction record")
      }
    } else {
      assert(!error, String(error))
      assert(resetCount === 1 && attemptOf.get(disconnectPrompt) === 2, "Did not recover with exactly one retry")
      assert([...attemptOf].every(([p, count]) => p === disconnectPrompt || count === 1), "Regenerated previously completed work")
      assert(completed.length === 1 && !JSON.stringify(completed).includes("INCOMPLETE_FIXTURE_OUTPUT"), "Missing complete checkpoint or leaked partial response")
      if (!auto) await say("继续。")
      assert(JSON.stringify(requests.at(-1)).includes("测试摘要"), "Continuation missing the final checkpoint")
    }
    console.log("PASS", auto ? "automatic" : "manual", overflow ? "chunk" : "whole", "response disconnect:", disconnectCancel ? "cancellation sends nothing further" : disconnectAlways ? "bounded failure keeps the history" : "retry, model and continuation")
  } else if (compactionModel) {
    const count = requests.length
    await compactNow()
    const mine = custom(count)
    assert(mine.length === 1 && mine[0].model === "replacement" && requestPaths[count] === "/selected/v1/chat/completions", "Compaction did not use the model OpenCode selects for it")
    assert((await info()).model?.providerID === "mock", "Compaction changed the session model")
    assert((await record())?.status === "completed", "Compaction did not complete")
    console.log("PASS the summary uses the configured compaction model and leaves the session model alone")
  } else if (providerErrors) {
    for (const name of Object.keys(PROVIDER_REJECTIONS)) {
      // Long enough to split even if it arrives as a single message.
      const text = `变体=${name} ` + "历史事实 ABC 中文🙂。".repeat(60)
      const own = await client.session.create({ title: `Provider refusal: ${name}`, location: { directory } })
      await client.session.switchModel({ sessionID: own.id, model: { providerID: "mock", id: "test" } })
      await client.session.prompt({ sessionID: own.id, text }); await client.session.wait({ sessionID: own.id })
      const from = requests.length
      await client.session.compact({ sessionID: own.id }); await client.session.wait({ sessionID: own.id })
      const mine = custom(from)
      const whole = mine.filter(r => promptText(r).includes("<conversation-history>"))
      const split = mine.filter(r => JSON.stringify(r).includes("[compact-stage: fragment]")).length
      const merged = mine.filter(r => JSON.stringify(r).includes("[compact-stage: merge]")).length
      const checkpoint: any = (await client.session.context({ sessionID: own.id })).find((m: any) => m.type === "compaction")
      assert(whole.length === 1 && mine[0] === whole[0] && promptText(whole[0]).includes(`变体=${name}`), `${name}: the whole history was not the first request (${mine.length} requests)`)
      assert(providerHits.filter(hit => hit === name).length === 1, `${name}: the refusal was answered ${providerHits.filter(hit => hit === name).length} times`)
      assert(split >= 2 && merged >= 1, `${name}: did not split and merge (${split} fragments, ${merged} merges)`)
      assert(checkpoint?.status === "completed" && checkpoint.summary.includes(summaryText), `${name}: compaction did not complete: ${JSON.stringify(checkpoint?.error ?? checkpoint).slice(0, 400)}`)
      console.log(`  ${name}: refused once, ${split} fragments, ${merged} merge, completed`)
    }
    noNative()
    console.log("PASS each provider's too-large refusal splits the history and the summary completes")
  } else if (serverErrors) {
    const count = requests.length, started = Date.now()
    await compactNow()
    const mine = custom(count)
    assert(mine.length === 3 && serverFaults === 2, `Expected three summary requests after two server faults, got ${mine.length} requests and ${serverFaults} faults`)
    const elapsed = Date.now() - started
    assert(elapsed >= 5500, `Retries did not back off: ${elapsed} ms`)
    assert(new Set(mine.map(promptText)).size === 1, "Retry changed the request")
    const checkpoint = await record()
    assert(checkpoint?.status === "completed" && checkpoint.summary.includes(summaryText), `Compaction did not complete after the faults cleared: ${JSON.stringify(checkpoint?.error ?? checkpoint).slice(0, 400)}`)
    assert(checkpoint.tokens.input === estimateTokens(promptText(mine[0])) && checkpoint.tokens.output === estimateTokens(summaryText), `Failed attempts were reported as usage: ${JSON.stringify(checkpoint.tokens)}`)
    await say("继续讨论 GC。")
    assert(JSON.stringify(requests.at(-1)).includes("测试摘要"), "Continuation missing the checkpoint")
    console.log(`PASS two server faults are retried with backoff (${elapsed} ms) and the summary completes`)
  } else if (rateLimit) {
    // OpenCode resends a refused request inside each plugin call as well, so a throttle meets two layers of retry.
    const count = requests.length, started = Date.now()
    await compactNow()
    const mine = custom(count)
    const elapsed = Date.now() - started
    console.log(`  summary requests=${mine.length}, throttled=${rateLimited}, elapsed=${elapsed} ms`)
    assert(mine.length === 7 && rateLimited === 6, `Expected seven summary requests after six refusals, got ${mine.length} and ${rateLimited}`)
    assert(elapsed >= 20000, `Retries did not back off: ${elapsed} ms`)
    assert(new Set(mine.map(promptText)).size === 1, "Retry changed the request")
    const checkpoint = await record()
    assert(checkpoint?.status === "completed" && checkpoint.summary.includes(summaryText), `Compaction did not complete after the throttle lifted: ${JSON.stringify(checkpoint?.error ?? checkpoint).slice(0, 400)}`)
    assert(checkpoint.tokens.input === estimateTokens(promptText(mine[0])) && checkpoint.tokens.output === estimateTokens(summaryText), `Refused attempts were reported as usage: ${JSON.stringify(checkpoint.tokens)}`)
    noNative()
    console.log(`PASS a throttle is retried on both layers until the summary completes (${elapsed} ms)`)
  } else if (overflow) {
    const count = requests.length
    if (auto) await say("继续测试自动压缩。")
    else await compactNow()
    const mine = custom(count)
    assert(mine.length > 3, "Recovery did not split and retry")
    assert(fragments >= 2, "Missing chunk processing")
    assert(mine.every(r => r.model === "test"), "The model changed during recovery")
    const completed = (await compactions()).filter(m => m.status === "completed")
    if (overflowFail) {
      assert(completed.length === 0, "A partial summary was committed")
      await original()
      assert(!mine.some(r => JSON.stringify(r).includes("[compact-stage: merge]")), "Merged after a failed chunk")
      if (auto) assert((await info()).outcome === "failed", "Automatic failure did not stop")
      else assert(String((await record())?.error?.message).includes("fixture chunk failure"), `Missing chunk failure reason: ${JSON.stringify((await record())?.error)}`)
      console.log("PASS", auto ? "automatic" : "manual", "chunk failure preserves the history and the reason without committing a summary")
    } else {
      assert(completed.length === 1, "Expected exactly one completed summary")
      assert(JSON.stringify(mine.at(-1)).includes("[compact-stage: merge]"), "The final result was not merged")
      assert(completed[0].tokens.input > 0 && completed[0].tokens.output > 0, "Missing usage on the recovered checkpoint")
      if (!auto) await say("继续讨论 GC。")
      assert(JSON.stringify(requests.at(-1)).includes("测试摘要"), "Continuation did not receive the final checkpoint")
      console.log("PASS", auto ? "automatic" : "manual", "overflow recovery and continuation")
    }
  } else if (rejectAll && !auto) {
    const count = requests.length
    await compactNow()
    const failed = await record()
    assert(failed?.status === "failed", "A failed summary was recorded as a success")
    assert(String(failed.error?.message).includes("fixture generation rejected"), `Missing failure reason: ${JSON.stringify(failed.error)}`)
    assert(requests.length - count === 1, "Failure fell back to the native template or retried")
    noNative()
    await original()
    rejectAll = false
    await compactNow()
    assert((await record())?.status === "completed", "Could not compact the session again after a failure")
    console.log("PASS failure keeps the reason and the history, does not fall back, and permits a retry")
  } else if (auto) {
    if (rejectAll) await client.session.prompt({ sessionID: session.id, text: "继续测试自动压缩。" }).catch(() => {})
    else await say("继续测试自动压缩。")
    await client.session.wait({ sessionID: session.id })
    const history = await context()
    const mine = custom()
    assert(mine.length === 1 && mine[0].model === "test", "Unexpected summary requests for automatic compaction")
    assert(!JSON.stringify(mine[0]).includes("用户提示"), "The removed prompt section leaked")
    noNative()
    if (rejectAll) {
      assert((await info()).outcome === "failed", "A failed automatic summary did not stop execution")
      assert(!history.some(m => m.type === "compaction" && m.status === "completed"), "A failed automatic summary was persisted")
      assert(requests.length === 2, "A failed automatic summary fell back or continued")
      console.log("PASS automatic failure preserves the history without fallback")
    } else {
      const checkpoint = (await compactions()).find(m => m.reason === "auto")
      assert(checkpoint?.status === "completed" && checkpoint.summary.includes(summaryText), "Automatic compaction did not complete with the plugin summary")
      assert(requests.length === 3, "The agent did not resume after automatic compaction")
      assert(JSON.stringify(requests.at(-1)).includes("测试摘要"), "The next model call did not receive the checkpoint")
      console.log("PASS automatic compaction and agent continuation")
    }
  } else if (hold) {
    if (argv.includes("--hold-native")) { child.kill(); await child.exited }
    await writeFile(join(root, "attach.json"), JSON.stringify({ url, sessionID: session.id, directory, env, root }))
    console.log("HOLD", join(root, "attach.json"))
    await new Promise<void>(done => { process.on("SIGTERM", done); process.on("SIGINT", done) })
  } else {
    const before = (await info()).tokens
    const count = requests.length
    await compactNow()
    const checkpoint = await record()
    assert(checkpoint?.status === "completed" && checkpoint.reason === "manual" && checkpoint.summary.includes(summaryText), "Manual compaction did not use the plugin summary")
    const mine = custom(count)
    assert(mine.length === 1, `Expected one summary request, got ${requests.length - count}`)
    const prompt = promptText(mine[0])
    assert(mine[0].model === "test", "Compaction did not use the session model")
    assert(!prompt.includes("用户提示"), "The removed prompt section leaked")
    noNative()
    assert(checkpoint.tokens.input === estimateTokens(prompt) && checkpoint.tokens.output === estimateTokens(summaryText), `Usage estimate mismatch: ${JSON.stringify(checkpoint.tokens)}`)
    const after = (await info()).tokens
    assert(after.input - before.input === checkpoint.tokens.input && after.output - before.output === checkpoint.tokens.output, "Reported usage was not added to the session totals exactly once")
    await say("继续讨论 GC。")
    assert(JSON.stringify(requests.at(-1)).includes("测试摘要"), "Continuation missing the checkpoint")
    console.log("PASS manual compaction through the public interface: plugin template, session model, usage reported once")
  }
} catch (error) {
  keep = true
  console.error("FAILED; fixture kept at", root)
  throw error
} finally {
  releaseGate(); child.kill(); await child.exited; proxy.closeAllConnections(); proxy.close(); model.stop()
  if (!keep) await rm(root, { recursive: true, force: true })
}
