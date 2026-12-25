// Estimated usage for the compaction record and the session totals: the plugin's own model calls
// report none. OpenCode estimates characters / 4, which reads several times low for CJK text, where
// a character is about one token, so those characters are counted one by one.
const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uff00-\uffef]/g

export type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }

export function estimateTokens(text: string): number {
  const cjk = (text.match(CJK) ?? []).length
  return cjk + Math.round((text.length - cjk) / 4)
}
