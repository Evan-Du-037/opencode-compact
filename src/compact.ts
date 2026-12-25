import type { OpenCodeClient, LocationRef, ModelRef } from "@opencode/client"
import { compactRpc } from "./rpc.ts"
import type { Fields } from "./core.ts"
export async function compactSession(input: { client: OpenCodeClient; location: LocationRef; sessionID: string; fields: Fields; model?: ModelRef; signal?: AbortSignal }) {
  const result = await input.client.rpc(compactRpc).compact({ sessionID: input.sessionID, instructions: input.fields.instructions, ...(input.model ? { model: input.model } : {}) }, { location: input.location, signal: input.signal }) as { ok: boolean; error?: string }
  if (!result.ok) throw new Error(result.error || "压缩未完成。")
}

async function rollbackSession(client: OpenCodeClient, sessionID: string) {
  const session = { sessionID }
  const [info, pending] = await Promise.all([client.session.get(session), client.session.inbox.list(session)])
  if (pending.length) throw new Error("会话有排队中的操作，请等它们处理完。")
  return info
}

export async function undoCompact(client: OpenCodeClient, sessionID: string) {
  const session = { sessionID }
  if ((await rollbackSession(client, sessionID)).revert)
    throw new Error("会话已有待确认的回退，请先处理。")
  const history = await client.session.context(session)
  const checkpoint = history.findLast(message => message.type === "compaction" && message.status === "completed")
  if (!checkpoint) throw new Error("此会话没有可撤回的已完成压缩。")
  // OpenCode commits a staged revert when the user continues with a new prompt.
  await client.session.revert.stage({ ...session, messageID: checkpoint.id, files: false })
}

export async function redoCompact(client: OpenCodeClient, sessionID: string) {
  const session = { sessionID }
  const { revert } = await rollbackSession(client, sessionID)
  if (!revert) throw new Error("没有可恢复的压缩回退。发出新消息后，原回退无法再恢复。")
  const boundary = await client.session.message.get({ ...session, messageID: revert.messageID })
  if (boundary.type !== "compaction" || boundary.status !== "completed" || revert.partID || revert.files?.length)
    throw new Error("当前待确认的回退不属于压缩回退。")
  await client.session.revert.clear(session)
}
