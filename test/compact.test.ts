import { test, expect } from "bun:test"
import { compactSession, redoCompact, undoCompact } from "../src/compact.ts"
test("v2 RPC carries literal text and location; errors retain server reason", async () => {
 const calls: any[]=[]
 const client:any={rpc:()=>({compact:async(...args:any[])=>{calls.push(args);return {ok:false,error:"具体错误"}}})}
 await expect(compactSession({client,location:{directory:"/project"},sessionID:"s",fields:{instructions:"  原文\n"}})).rejects.toThrow("具体错误")
 expect(calls[0][0]).toEqual({sessionID:"s",instructions:"  原文\n"})
 expect(calls[0][1].location).toEqual({directory:"/project"})
})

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

test("redo compact leaves a staged ordinary message revert alone", async () => {
 const client: any = { session: {
  get: async () => ({ revert: { messageID: "user" } }),
  inbox: { list: async () => [] },
  message: { get: async () => ({ type: "user" }) },
 } }
 await expect(redoCompact(client, "s")).rejects.toThrow("不属于压缩回退")
})
test("RPC sends the selected provider, model, and variant without committing an ordinary prompt", async () => {
 const calls: any[]=[]
 const client:any={rpc:()=>({compact:async(...args:any[])=>{calls.push(args);return {ok:true}}})}
 const model={providerID:"new-provider",id:"new-model",variant:"max"}
 await compactSession({client,location:{directory:"/project"},sessionID:"s",fields:{instructions:""},model})
 expect(calls[0][0]).toEqual({sessionID:"s",instructions:"",model})
})
