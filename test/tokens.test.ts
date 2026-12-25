import { test, expect } from "bun:test"
import { estimateTokens } from "../src/tokens.ts"

test("CJK characters count one token each and four other characters count as one", () => {
  expect(estimateTokens("")).toBe(0)
  expect(estimateTokens("abcd".repeat(10))).toBe(10)
  expect(estimateTokens("中文摘要".repeat(10))).toBe(40)
  expect(estimateTokens("中文摘要abcd")).toBe(5)
  expect(estimateTokens("中文摘要，：")).toBe(6)
})
