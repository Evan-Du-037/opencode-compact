import { test, expect } from "bun:test"
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compactionPrompt } from "../src/prompt.ts"

test("the bundled template is read verbatim, without the removed prompt section or markers", async () => {
  const template = await compactionPrompt()
  expect(template).toBe((await readFile(new URL("../compact-prompt.md", import.meta.url), "utf8")).trim())
  expect(template).not.toContain("用户提示")
  expect(template).not.toContain("{{")
})

test("the template is reread for every compaction; missing or empty files fail explicitly", async () => {
  const root = await mkdtemp(join(tmpdir(), "compact-prompt-test-")), file = join(root, "prompt.md")
  try {
    await writeFile(file, "  第一版措辞\n")
    expect(await compactionPrompt(file)).toBe("第一版措辞")
    await writeFile(file, "新措辞已生效")
    expect(await compactionPrompt(file)).toBe("新措辞已生效")
    await writeFile(file, " \n\t")
    await expect(compactionPrompt(file)).rejects.toThrow("压缩模板为空")
    await rm(file)
    await expect(compactionPrompt(file)).rejects.toThrow("无法读取压缩模板")
  } finally { await rm(root, { recursive: true, force: true }) }
})
