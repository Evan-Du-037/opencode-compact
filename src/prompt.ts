import { readFile } from "node:fs/promises"

export const defaultTemplate = new URL("../compact-prompt.md", import.meta.url)

/** Read on every compaction so wording changes do not require an OpenCode restart. */
export async function compactionPrompt(templatePath: string | URL = defaultTemplate): Promise<string> {
  let template: string
  try { template = await readFile(templatePath, "utf8") }
  catch (error) { throw new Error(`无法读取压缩模板 ${templatePath}：${error instanceof Error ? error.message : String(error)}`) }
  if (!template.trim()) throw new Error(`压缩模板为空：${templatePath}`)
  return template.trim()
}
