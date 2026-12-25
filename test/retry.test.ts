import { expect, test } from "bun:test"
import { isConnectionLoss, isRetryable, MAX_RETRIES, retryDelay, waitForRetry } from "../src/retry.ts"
import { summarizeHistory } from "../src/summary.ts"
import { estimateTokens } from "../src/tokens.ts"

const reset = () => new Error("Generate.ProviderRequestError: Connection lost while reading the response: ECONNRESET: The socket connection was closed unexpectedly.")
const refused = (fields: object, message = "provider failed") => Object.assign(new Error(message), fields)
const messages = [{ role: "user", content: "first history" }, { role: "user", content: "second history" }]
const base = () => ({ prompt: "RULES", messages, signal: new AbortController().signal, wait: async () => {} })
const overflow = () => new Error("context_length_exceeded")
const payload = (p: string) => JSON.parse(p.slice(p.lastIndexOf("\n") + 1))

test("only affirmative connection loss errors qualify, including wrapped socket causes", () => {
  for (const error of [reset(), { code: "ECONNRESET" }, new Error("request failed", { cause: { code: "EPIPE" } }), "socket hang up", { message: "UND_ERR_SOCKET: other side closed" }]) expect(isConnectionLoss(error)).toBe(true)
  const circular: any = {}; circular.cause = circular
  for (const error of [circular, new Error("network error"), new Error("401 Unauthorized"), new Error("429 rate limit"), new Error("System detected potentially unsafe or sensitive content"), overflow(), new Error("request timed out"), new DOMException("Aborted", "AbortError")]) expect(isConnectionLoss(error)).toBe(false)
})

test("backoff doubles from 2 s, caps at 10 s, honors the provider's wait and never exceeds 15 minutes", () => {
  expect([0, 1, 2, 3, 9].map(attempt => retryDelay(attempt))).toEqual([2000, 4000, 8000, 10000, 10000])
  expect(retryDelay(0, 30000)).toBe(30000)
  expect(retryDelay(3, 500)).toBe(10000)
  expect(retryDelay(0, 3_600_000)).toBe(900_000)
})

test("throttles, overload, server faults and lost connections are retried; credentials, rejected requests and content blocks fail at once", () => {
  for (const error of [
    refused({ reason: "rate_limit", status: 429 }, "Rate limit reached"),
    refused({ reason: "overloaded", status: 503 }),
    refused({ reason: "provider", status: 500 }, "internal server error"),
    refused({ reason: "provider" }, "fetch failed"),
    reset(),
    new Error("request failed", { cause: refused({ reason: "provider" }) }),
  ]) expect(isRetryable(error)).toBe(true)
  for (const error of [
    refused({ reason: "authentication", status: 401 }),
    refused({ reason: "content_filter" }),
    refused({ reason: "invalid_request" }, "unknown model"),
    new Error("模型返回了空摘要。"),
    new Error("network error"),
  ]) expect(isRetryable(error)).toBe(false)
})

test("a plan or balance limit shares the throttling category but is not retried", () => {
  for (const message of [
    "You exceeded your current quota, please check your plan and billing details.",
    "insufficient_quota", "usage_not_included", "FreeUsageLimitError",
    "余额不足，请充值后重试", "套餐已过期",
  ]) expect(isRetryable(refused({ reason: "rate_limit", status: 429 }, message))).toBe(false)
  expect(isRetryable(refused({ reason: "rate_limit", status: 429 }, "token_quota_exceeded: too many requests per minute"))).toBe(true)
})

test("a certificate failure is not retried", () => {
  expect(isRetryable(refused({ reason: "provider" }, "fetch failed: UNABLE_TO_VERIFY_LEAF_SIGNATURE"))).toBe(false)
})

test("a transient fault is retried with the same request until it clears, and reports its usage once", async () => {
  const prompts: string[] = [], delays: number[] = []
  const result = await summarizeHistory({ ...base(), wait: async ms => { delays.push(ms) }, generate: async p => {
    prompts.push(p)
    if (prompts.length <= MAX_RETRIES) throw refused({ reason: "provider", status: 500 })
    return "complete summary"
  } })
  expect(result.summary).toBe("complete summary")
  expect(prompts).toHaveLength(MAX_RETRIES + 1)
  expect(new Set(prompts).size).toBe(1)
  expect(delays).toEqual([2000, 4000, 8000, ...Array(MAX_RETRIES - 3).fill(10000)])
  expect(result.tokens.input).toBe(estimateTokens(prompts[0]))
  expect(result.tokens.output).toBe(estimateTokens("complete summary"))
})

test("ten retries is the bound, and the provider's last error is kept", async () => {
  let calls = 0
  const error = refused({ reason: "provider", status: 500 })
  await expect(summarizeHistory({ ...base(), generate: async () => { calls++; throw error } })).rejects.toBe(error)
  expect(calls).toBe(MAX_RETRIES + 1)
})

test("the wait the provider asked for is used for the next attempt", async () => {
  const delays: number[] = []
  let calls = 0
  const result = await summarizeHistory({ ...base(), wait: async ms => { delays.push(ms) }, generate: async () => {
    if (++calls === 1) throw Object.assign(new Error("Rate limit reached"), { reason: "rate_limit", status: 429, retryAfterMs: 45000 })
    return "after the wait"
  } })
  expect(result.summary).toBe("after the wait")
  expect(delays).toEqual([45000])
})

test("a refusal that will not clear is sent once", async () => {
  for (const error of [
    refused({ reason: "authentication", status: 401 }),
    refused({ reason: "invalid_request" }, "unknown model"),
    refused({ reason: "rate_limit" }, "You exceeded your current quota"),
  ]) {
    let calls = 0
    await expect(summarizeHistory({ ...base(), generate: async () => { calls++; throw error } })).rejects.toBe(error)
    expect(calls).toBe(1)
  }
})

test("a later chunk and merge retry independently without regenerating completed chunks", async () => {
  const counts = new Map<string, number>()
  const result = await summarizeHistory({ ...base(), generate: async p => {
    const count = (counts.get(p) ?? 0) + 1; counts.set(p, count)
    if (p.includes("<conversation-history>")) throw overflow()
    const data = payload(p)
    if (data.pieces) {
      const second = data.pieces[0].source === "m2"
      if (second && count < 3) throw reset()
      return JSON.stringify({ summary: second ? "second" : "first", quotes: [] })
    }
    expect(data.summaries).toEqual(["first", "second"])
    if (count < 3) throw reset()
    return "merged"
  } })
  expect(result.summary).toBe("merged")
  expect([...counts.values()]).toEqual([1, 1, 3, 3])
})

test("overflow after transport recovery still splits, while a policy error stops immediately", async () => {
  let full = 0
  const result = await summarizeHistory({ ...base(), generate: async p => {
    if (p.includes("<conversation-history>")) { if (++full === 1) throw reset(); throw overflow() }
    return payload(p).pieces ? JSON.stringify({ summary: "part", quotes: [] }) : "final"
  } })
  expect(result.summary).toBe("final")
  expect(full).toBe(2)
  let calls = 0
  await expect(summarizeHistory({ ...base(), generate: async () => {
    if (++calls === 1) throw reset()
    throw new Error("401 Unauthorized")
  } })).rejects.toThrow("401 Unauthorized")
  expect(calls).toBe(2)
})

test("cancelling the real backoff interrupts promptly without sending another request", async () => {
  const controller = new AbortController()
  let waiting!: () => void, calls = 0
  const ready = new Promise<void>(resolve => { waiting = resolve })
  const result = summarizeHistory({ ...base(), signal: controller.signal,
    wait: (ms, signal) => { const pending = waitForRetry(ms, signal); waiting(); return pending },
    generate: async () => { calls++; throw reset() },
  }).catch(error => error)
  await ready
  controller.abort()
  expect((await result).name).toBe("AbortError")
  expect(calls).toBe(1)
})

test("cancellation during a failed request takes precedence over retry classification", async () => {
  const controller = new AbortController()
  let waits = 0
  await expect(summarizeHistory({ ...base(), signal: controller.signal, wait: async () => { waits++ }, generate: async () => {
    controller.abort(new Error("cancelled")); throw reset()
  } })).rejects.toThrow("cancelled")
  expect(waits).toBe(0)
})

test("transport retries count against the existing overall 64-call cap", async () => {
  let calls = 0
  const attempts = new Map<string, number>()
  await expect(summarizeHistory({ ...base(), messages: Array.from({ length: 64 }, () => ({ role: "user", content: "history" })), generate: async p => {
    calls++
    if (p.includes("<conversation-history>")) throw overflow()
    const count = (attempts.get(p) ?? 0) + 1; attempts.set(p, count)
    if (count === 1) throw reset()
    if (payload(p).pieces.length > 1) throw overflow()
    return JSON.stringify({ summary: "fact", quotes: [] })
  } })).rejects.toThrow()
  expect(calls).toBe(64)
})
