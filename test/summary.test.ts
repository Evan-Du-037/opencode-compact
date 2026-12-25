import { test, expect } from "bun:test"
import { isTooLarge } from "../src/provider-error.ts"
import { summarizeHistory, splitPieces } from "../src/summary.ts"
import { estimateTokens } from "../src/tokens.ts"

const overflow = () => new Error("Generate.UnavailableError: context_length_exceeded: Your input exceeds the context window of this model.")
const signal = () => new AbortController().signal
const messages = [{ role: "user", content: "FIRST " + "中文🙂 内容。".repeat(600) }, { role: "assistant", content: "LAST decision" }]
const payload = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1))
const zero = { reasoning: 0, cache: { read: 0, write: 0 } }
const fragmentReply = JSON.stringify({ summary: "part", quotes: [] })

test("normal compaction still makes exactly one call with the unchanged prompt", async () => {
  const calls: string[] = []
  const result = await summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => { calls.push(p); return "done" } })
  expect(result.summary).toBe("done")
  expect(calls).toEqual([`RULES\n\n<conversation-history>\n${JSON.stringify(messages)}\n</conversation-history>`])
})

test("usage is estimated over every completed call, across whole, fragment and merge requests", async () => {
  const whole = await summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async () => "摘要" })
  expect(whole.tokens).toEqual({ input: estimateTokens(`RULES\n\n<conversation-history>\n${JSON.stringify(messages)}\n</conversation-history>`), output: 2, ...zero })
  const prompts: string[] = []
  const split = await summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => {
    prompts.push(p)
    if (p.includes("<conversation-history>")) throw overflow()
    return payload(p).pieces ? fragmentReply : "merged"
  } })
  // The whole-history request overflowed, so only the two fragments and the merge report usage.
  expect(prompts).toHaveLength(4)
  expect(prompts[0]).toContain("<conversation-history>")
  expect(split.summary).toBe("merged")
  expect(split.tokens).toEqual({ input: prompts.slice(1).reduce((sum, p) => sum + estimateTokens(p), 0), output: 2 * estimateTokens(fragmentReply) + estimateTokens("merged"), ...zero })
})

test("calls that fail or are abandoned report no usage", async () => {
  let calls = 0
  const result = await summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => {
    if (++calls === 1) throw new Error("provider failed")
    return "摘要"
  } }).catch(error => error)
  expect(result.message).toBe("provider failed")
  // A failed draft reports nothing; nothing is returned to report from.
  const controller = new AbortController()
  const stopped = await summarizeHistory({ prompt: "RULES", messages, signal: controller.signal, generate: async p => {
    if (p.includes("<conversation-history>")) throw overflow()
    controller.abort(new Error("cancelled"))
    return fragmentReply
  } }).catch(error => error)
  expect(stopped.message).toBe("cancelled")
})

test("whole and split compaction exclude provider state while preserving text and tool payloads", async () => {
  const reasoning = { type: "reasoning", text: "可读的推理摘要" }
  const toolCall = { type: "tool-call", name: "read", input: { providerMetadata: "tool input value" } }
  const toolResult = { type: "tool-result", name: "read", result: { providerMetadata: "tool output value" } }
  const original = [
    { role: "user", content: "保留原文" },
    { role: "assistant", providerMetadata: { anotherProvider: { state: "MESSAGE_STATE" } }, content: [
      { ...reasoning, providerMetadata: { openai: { reasoningEncryptedContent: "ENCRYPTED_STATE".repeat(1_000) } } },
      { ...toolCall, providerMetadata: { google: { thoughtSignature: "THOUGHT_SIGNATURE" } } },
    ] },
    { role: "tool", content: [toolResult] },
  ]
  const expected = [original[0], { role: "assistant", content: [reasoning, toolCall] }, original[2]]
  const originalJSON = JSON.stringify(original)
  const run = async (forceSplit: boolean) => {
    const pieces: string[] = []
    const result = await summarizeHistory({ prompt: "RULES", messages: original, signal: signal(), generate: async p => {
      if (p.includes("<conversation-history>")) {
        expect(p).toBe(`RULES\n\n<conversation-history>\n${JSON.stringify(expected)}\n</conversation-history>`)
        if (forceSplit) throw overflow()
        return "whole summary"
      }
      const data = payload(p)
      if (!data.pieces) return "merged summary"
      for (const piece of data.pieces) pieces.push(piece.text)
      return JSON.stringify({ summary: "part", quotes: [] })
    } })
    expect(result.summary).toBe(forceSplit ? "merged summary" : "whole summary")
    expect(pieces).toEqual(forceSplit ? expected.map(message => JSON.stringify(message)) : [])
  }
  await run(false)
  await run(true)
  expect(JSON.stringify(original)).toBe(originalJSON)
})

test("attachment bytes stay out of whole and split summaries while file references and text survive", async () => {
  const base64 = Buffer.alloc(380_000, 0xab).toString("base64")
  const png = { type: "file", name: "bandwidth.png", mime: "image/png", uri: `data:image/png;base64,${base64}` }
  const report = { type: "file", name: "results.pdf", mime: "application/pdf", uri: "file:///project/results.pdf" }
  const original = [
    { role: "user", content: [{ type: "media", filename: "figure.png", media: { source: { type: "base64", mediaType: "image/png", data: base64 } } }] },
    { role: "tool", content: [
      { type: "tool-result", name: "read", result: { type: "content", value: [{ type: "text", text: "Read completed" }, png, report] } },
      { type: "tool-result", name: "read", result: { type: "error", value: { error: "Partial result", content: [png] } } },
      { type: "tool-result", name: "lookup", result: { type: "json", value: { type: "file", uri: "literal business data" } } },
    ] },
    { role: "assistant", content: [{ type: "text", text: "The figure shows a bandwidth drop." }] },
  ]
  const originalJSON = JSON.stringify(original)
  for (const forceSplit of [false, true]) {
    let wholeHistory: unknown[] = []
    const fragments: unknown[] = []
    const result = await summarizeHistory({ prompt: "RULES", messages: original, signal: signal(), generate: async prompt => {
      expect(prompt.length).toBeLessThan(5_000)
      if (prompt.includes("<conversation-history>")) {
        wholeHistory = JSON.parse(prompt.split("\n")[3]!)
        if (forceSplit) throw overflow()
        return "whole summary"
      }
      const data = payload(prompt)
      if (!data.pieces) return "merged summary"
      for (const piece of data.pieces) fragments.push(JSON.parse(piece.text))
      return JSON.stringify({ summary: "part", quotes: [] })
    } })
    expect(result.summary).toBe(forceSplit ? "merged summary" : "whole summary")
    expect(fragments).toEqual(forceSplit ? wholeHistory : [])
    const history = JSON.stringify(wholeHistory)
    for (const text of ["figure.png", "bandwidth.png", "image/png", "application/pdf", report.uri, "Read completed", "Partial result", "literal business data", "The figure shows a bandwidth drop."])
      expect(history).toContain(text)
    expect(history).not.toContain("data:image/png;base64")
    expect(history).toContain('"contentOmitted":true')
  }
  expect(JSON.stringify(original)).toBe(originalJSON)
})

test("overflow splits disjoint source ranges, retains all text and quotes, then merges in order", async () => {
  const accepted: any[] = [], calls: string[] = []
  const result = await summarizeHistory({ prompt: "BASE_REQUIREMENTS", messages, signal: signal(), generate: async p => {
    calls.push(p)
    if (p.includes("<conversation-history>")) throw overflow()
    const data = payload(p)
    if (data.pieces) {
      if (data.pieces.reduce((n: number, p: any) => n + p.text.length, 0) > 2200) throw overflow()
      accepted.push(...data.pieces)
      return JSON.stringify({ summary: data.pieces.map((p: any) => `${p.source}:${p.start}`).join(","), quotes: data.pieces.some((p: any) => p.source === "m2") ? [{ source: "m2", text: "LAST decision" }] : [] })
    }
    expect(data.summaries).toEqual(accepted.map(p => `${p.source}:${p.start}`))
    return "final self-contained summary"
  } })
  expect(result.summary).toContain("final self-contained summary")
  expect(result.summary).toContain("LAST decision")
  for (let i = 0; i < messages.length; i++) {
    const chunks = accepted.filter(p => p.source === `m${i + 1}`)
    expect(chunks.map(p => p.text).join("")).toBe(JSON.stringify(messages[i]))
    for (let j = 1; j < chunks.length; j++) expect(chunks[j].start).toBe(chunks[j - 1].end)
  }
  expect(calls.every(p => p.startsWith("BASE_REQUIREMENTS"))).toBe(true)
  expect(calls.filter(p => p.includes("[compact-stage: fragment]")).every(p => p.includes("而不是完整会话"))).toBe(true)
})
test("huge individual messages split without breaking Unicode pairs", () => {
  const text = "🙂".repeat(513)
  const split = splitPieces([{ source: "m1", text, start: 0, end: text.length }])!
  expect(split.flat().map(p => p.text).join("")).toBe(text)
  expect(split[0][0]!.text.endsWith("🙂")).toBe(true)
  expect(split[1][0]!.text.startsWith("🙂")).toBe(true)
})
test("prefer complete turns when splitting", () => {
  const pieces = ["user", "assistant", "tool", "user", "assistant"].map((role, i) => ({ source: `${i}`, role, text: "abc", start: 0, end: 3 }))
  expect(splitPieces(pieces)![0]).toHaveLength(3)
})
test("merge overflow uses multiple levels, including one overly verbose intermediate", async () => {
  const mergeSizes: number[] = []
  let merges = 0
  const result = await summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => {
    if (p.includes("<conversation-history>")) throw overflow()
    const data = payload(p)
    if (data.pieces) return JSON.stringify({ summary: "DETAIL ".repeat(500), quotes: [] })
    mergeSizes.push(data.summaries.join("").length)
    if (data.summaries.join("").length > 2000) throw overflow()
    merges++
    return "merged detail"
  } })
  expect(result.summary).toBe("merged detail")
  expect(merges).toBeGreaterThan(2)
  expect(mergeSizes[0]).toBe(7000)
})
test("non-overflow errors never trigger splitting", async () => {
  for (const message of ["System detected potentially unsafe or sensitive content", "401 Unauthorized", "rate limit", "network error"]) {
    let calls = 0
    await expect(summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async () => { calls++; throw new Error(message) } })).rejects.toThrow(message)
    expect(calls).toBe(1)
  }
})
test("every wording OpenCode reads as too large starts splitting; throttles and other refusals do not", async () => {
  const refused = (status: number, message: string) => Object.assign(new Error(message), { status })
  for (const error of [
    new Error("Prompt 超长"),
    new Error("Prompt too long"),
    new Error("Your input exceeds the context window of this model. Please adjust your input and try again."),
    new Error("prompt is too long: 215000 tokens > 200000 maximum"),
    new Error("input length and `max_tokens` exceed context limit: 210000 + 32000 > 200000"),
    new Error("The input token count exceeds the maximum number of tokens allowed (1000000 vs 65536)."),
    new Error("Request entity too large"),
    refused(413, "upstream rejected the request"),
    // Z.ai's and OpenCode Console's 64 MiB request-body caps.
    new Error("Request size exceeds the limit of 67108864 bytes"),
    new Error("Request bodies must be at most 1048576 bytes"),
    new Error("context_length_exceeded: Your input exceeds the context window of this model."),
    Object.assign(new Error("Prompt 超长"), { reason: "invalid_request", status: 400 }),
    { cause: new Error("Request entity too large") },
  ]) expect(isTooLarge(error)).toBe(true)
  for (const error of [
    new Error("Rate limit reached"), new Error("Too many requests"), new Error("too many tokens, please wait"),
    new Error("fixture generation rejected"), new Error("401 Unauthorized"), new Error("network error"),
  ]) expect(isTooLarge(error)).toBe(false)
  // End to end: the refusal OpenCode hands the plugin makes the whole-history request split.
  const pieces: string[] = []
  const result = await summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => {
    if (p.includes("<conversation-history>")) throw Object.assign(new Error("Prompt 超长"), { reason: "invalid_request", status: 400 })
    if (payload(p).pieces) { pieces.push(p); return JSON.stringify({ summary: "part", quotes: [] }) }
    return "merged after a real refusal"
  } })
  expect(pieces).toHaveLength(2)
  expect(result.summary).toBe("merged after a real refusal")
})
test("failure in a later chunk never returns a partial summary", async () => {
  let fragments = 0
  await expect(summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => {
    if (p.includes("<conversation-history>")) throw overflow()
    if (++fragments === 2) throw new Error("connection lost")
    return JSON.stringify({ summary: "first part", quotes: [] })
  } })).rejects.toThrow("connection lost")
  expect(fragments).toBe(2)
})
test("cancellation stops between chunks even if the generator resolves after abort", async () => {
  const controller = new AbortController()
  let calls = 0
  await expect(summarizeHistory({ prompt: "RULES", messages, signal: controller.signal, generate: async p => {
    calls++
    if (p.includes("<conversation-history>")) throw overflow()
    controller.abort(new Error("cancelled"))
    return JSON.stringify({ summary: "partial", quotes: [] })
  } })).rejects.toThrow("cancelled")
  expect(calls).toBe(2)
})
test("malformed or invented quotations fail closed", async () => {
  for (const reply of ["not json", JSON.stringify({ summary: "partial", quotes: [{ source: "m1", text: "FABRICATED QUOTE" }] }), "null"]) {
    await expect(summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => {
      if (p.includes("<conversation-history>")) throw overflow()
      return reply
    } })).rejects.toThrow("未提交摘要")
  }
})
test("irreducible overflow and non-shrinking merge terminate", async () => {
  let calls = 0
  await expect(summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async () => { calls++; throw overflow() } })).rejects.toThrow("无法在保留全部")
  expect(calls).toBeLessThan(20)
  await expect(summarizeHistory({ prompt: "RULES", messages, signal: signal(), generate: async p => {
    if (p.includes("<conversation-history>")) throw overflow()
    const data = payload(p)
    if (data.pieces) return JSON.stringify({ summary: "stable", quotes: [] })
    if (data.summaries.length > 1) throw overflow()
    return data.summaries[0]
  } })).rejects.toThrow("未能缩短")
})

test("total generation calls are capped across fragment and merge recursion", async () => {
  let calls = 0
  const many = Array.from({ length: 128 }, () => ({ role: "user", content: "history" }))
  await expect(summarizeHistory({ prompt: "RULES", messages: many, signal: signal(), generate: async p => {
    calls++
    if (p.includes("<conversation-history>")) throw overflow()
    const data = payload(p)
    if (data.pieces.length > 1) throw overflow()
    return JSON.stringify({ summary: "fact", quotes: [] })
  } })).rejects.toThrow("64 次调用上限")
  expect(calls).toBe(64)
})
test("a huge template cannot cause unbounded retries", async () => {
  let calls = 0
  await expect(summarizeHistory({ prompt: "RULES ".repeat(10000), messages, signal: signal(), generate: async () => { calls++; throw overflow() } })).rejects.toThrow("压缩模板本身也可能过长")
  expect(calls).toBeLessThan(20)
})
test("validated verbatim text survives rewriting in the merge response", async () => {
  const quote = "A  B\n中文🙂 original"
  const result = await summarizeHistory({ prompt: "RULES", messages: [{ role: "user", content: quote }, { role: "assistant", content: "later" }], signal: signal(), generate: async p => {
    if (p.includes("<conversation-history>")) throw overflow()
    const data = payload(p)
    if (data.pieces) return JSON.stringify({ summary: "Context of original quotation", quotes: data.pieces[0].source === "m1" ? [{ source: "m1", text: quote }] : [] })
    return "Context of original quotation: A B paraphrased"
  } })
  expect(result.summary).toContain(quote)
})
