import { test, expect } from "bun:test"
import { redoCompact, undoCompact } from "../src/compact.ts"

test("undo stages the latest completed checkpoint even with later messages and a later failed compaction", async () => {
  const stageCalls: unknown[] = []
  const client: any = { session: {
    get: async () => ({}),
    inbox: { list: async () => [] },
    context: async () => [
      { type: "compaction", status: "completed", id: "first" },
      { type: "compaction", status: "completed", id: "latest" },
      { type: "user", id: "after" },
      { type: "compaction", status: "failed", id: "failed" },
    ],
    revert: { stage: async (input: unknown) => { stageCalls.push(input) } },
  } }
  await undoCompact(client, "s")
  expect(stageCalls).toEqual([{ sessionID: "s", messageID: "latest", files: false }])
})

test("undo refuses while a revert is pending or the session has queued work", async () => {
  await expect(undoCompact({ session: {
    get: async () => ({ revert: { messageID: "user" } }), inbox: { list: async () => [] },
  } } as any, "s")).rejects.toThrow("已有待确认的回退")
  await expect(undoCompact({ session: {
    get: async () => ({}), inbox: { list: async () => [{ id: "queued" }] },
  } } as any, "s")).rejects.toThrow("有排队中的操作")
})

test("redo compact leaves a staged ordinary message revert alone", async () => {
  const client: any = { session: {
    get: async () => ({ revert: { messageID: "user" } }),
    inbox: { list: async () => [] },
    message: { get: async () => ({ type: "user" }) },
  } }
  await expect(redoCompact(client, "s")).rejects.toThrow("不属于压缩回退")
})
