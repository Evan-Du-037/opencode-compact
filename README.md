# OpenCode Compact

让 OpenCode v2 的**所有会话压缩**都使用你自己的摘要模板 `compact-prompt.md`，其余行为与原生 `/compact` 相同。最近在 v2.6.7 验证，只使用公开插件接口，不修改 OpenCode 源码。

## 它做什么

- **后台接管每一次压缩。** 不管请求来自终端、桌面、网页还是 API，也不管是手动还是自动触发，摘要都按 `compact-prompt.md` 生成。
- **界面上看不到它。** 没有表单、进度条或提示，压缩时显示的是 OpenCode 自己的界面。
- **模型和原生一致。** 使用 OpenCode 为这次压缩选定的模型：配置了 compaction agent 的模型就用它，否则用会话当前模型。
- **终端里多两个命令。** `/undo-compact` 回退到最近一次压缩之前，`/redo-compact` 恢复。

## 和原生相比的两处差别

1. **压缩进行中没有实时文字。** 原生压缩会边生成边显示摘要；接管后只显示转圈，摘要在完成后一次出现。插件接口只能订阅前端事件、不能发送，所以这一条补不上。压缩完成后的显示完全相同。
2. **用量数字是估算的。** 插件调用模型的接口不返回用量，所以压缩那一行的“N in · M out”和会话统计里这一笔是估算值。估算规则：中文字每个算 1 个 token，其余每 4 个字符算 1 个；费用由 OpenCode 按模型价目表从估算的 token 数计算。

   OpenCode 自己的估算是字符数 ÷ 4，对中文会低估数倍。它平时的上下文长度显示不受影响，因为那个数取自模型上报的真实用量；这里需要估算，是因为插件自己的模型调用拿不到真实值。

## 失败时

生成失败时压缩**直接失败**，压缩记录里保留报错原因，不会退回 OpenCode 自带的模板。可能的失败包括模型报错、返回空摘要、模板读不到或为空、超限分块无法恢复等。自动压缩失败会停止当前这一轮的执行，之后可以手动重新压缩。

## 超长历史的处理

1. 将本次 hook 提供的历史按顺序拆成不相交的部分，优先保持完整对话轮次，再按消息拆分；单条消息过长时继续拆分文本。不会通过删除旧消息来缩小输入。
2. 每段携带同一份模板，并明确告知模型这只是部分历史；超限的段继续拆小，成功的段不做。
3. 按历史顺序合并中间摘要，协调后来对早期决定的修改或撤回。合并输入仍超限时继续分层处理，直到得到一份自成一体的摘要。
4. 分段模型标记的保留原文必须与对应历史字符串匹配；通过核对的原文由程序单独携带，最终正文未包含时会逐字附在末尾。原文的定位和跨段理解仍依赖模型，不能保证找到所有所需片段。
5. 所有阶段成功后才提交最终摘要。格式错误、原文不匹配、不可恢复的提供商错误或取消都会停止；不会把部分结果写成成功压缩。

正常情况下只生成一次摘要；服务商以“请求太长”拒绝后才分块。超限按 OpenCode 使用的同一张报错文字表识别，覆盖智谱（`Prompt 超长`）、OpenAI、Anthropic、Gemini 等服务商的写法，HTTP 413 也算在内；限流、认证失败这类拒绝不会触发分块。分块会增加调用次数和费用，中间摘要仅保存在内存，失败后再次压缩会重新开始。每次最多 64 次生成调用、12 层拆分、6 轮合并；过小片段仍超限或摘要不再缩短时停止。分块路径保留原文总计不超过 32000 字符，最终结果不超过 48000 字符；超过会报错而不是截断。这些是工作量和文本大小限制，不等同于模型 token 窗口的精确估算。

## 出错重试

摘要请求因**临时故障**失败时，同一个请求原样重发：等待时间从 2 秒起逐次翻倍，单次最长 10 秒，最多重试 10 次（每次都失败时，插件自己累计等待约 84 秒）；服务商在报错里说明了多久后再试时照办，最长 15 分钟。会重试的情况：

- 限流（HTTP 429）、服务商过载、服务端错误（如 HTTP 500）；
- 连接中断（`ECONNRESET`、`EPIPE`、`socket hang up` 等）。

限流时实际发出的请求更多、等得更久：OpenCode 在插件的每次调用内部，对被限流的请求还会按同样的节奏再发最多 3 次（实测两次调用共 7 次请求、约 22 秒）。两层叠加，持续限流时按实测推算约 4 分钟才放弃。

不会重试的情况：认证失败、请求被拒（如模型名写错）、内容审核拦截、额度或余额用完、证书错误。重试保持原模型和提示词；分块和合并阶段只重试当前失败的请求，已完成结果继续保存在内存中。等待期间可用 OpenCode 原生中止，不再继续重试。

断连前服务端可能已执行请求，因此重试可能重复计费。重试计入每次压缩的 64 次调用上限；持续失败时不提交半截摘要。

这套规则照搬 OpenCode 对自己模型调用的重试策略，但插件接口看不到的东西做不到一样：

- **额度用完只能按文字区分。** 原生靠错误代码区分“限流”和“额度用完”，插件拿到的错误里没有代码，只能按报错文字里常见的额度字样判断（含中文写法）。判断不出的会当作限流重试，多等约 84 秒后才失败。
- **看不到超时。** 原生对超时最多重试 3 次，这里没有这个限制。
- **网络不通没有单独的一小时预算。** 原生对“主机解析不到、没有路由”这类错误按自己的节奏重试最多一小时。
- **没有随机抖动。** 原生会在等待时间上加一点随机量，避免多个请求同时重发。
- **看不到服务商的“是否建议重试”响应头**（`x-should-retry`）。
- **模型输出无法解析时也会重试。** 原生对这类错误不重试；插件拿到的这类错误和服务端错误是同一个类别。

## 撤销和恢复压缩

在空闲会话输入 `/undo-compact` 会回退到最近一次成功压缩之前，暂时撤下该次压缩的摘要和之后的所有消息。发出新消息或再次压缩前，可以用 `/redo-compact` 恢复摘要及后续消息。发出新消息或再次压缩会确认回退，此后 `/redo-compact` 会拒绝恢复。有排队任务时需等它们结束。这两个命令只在终端界面里存在。

## 微调压缩提示词

编辑根目录的 `compact-prompt.md`，每次压缩都会重新读取，不需要重启。模板为空或读不到时，压缩失败并给出原因。也可以在 `opencode.json(c)` 的插件项里用 `"options": { "templatePath": "…" }` 指定另一个模板文件。

模板的内容没有格式要求，整篇文字会原样发给模型。分块与合并阶段的说明在 `prompts/fragment.md`、`prompts/merge.md`，进入超限恢复时重新读取；分块说明中的 JSON 输出格式须保留。

## 后台预生成

OpenCode 可以在会话空闲时提前生成摘要（`compaction.background`，默认开启）。后台预生成同样使用本模板，不产生压缩记录，也不受“压缩被打断即停止”的影响；摘要生成期间可以继续发送新消息。设置 `compaction.background: false` 可关闭后台预生成。

## 安装

需要 Node.js、npm 和 OpenCode v2.6.7：

```bash
cd ~/Tools/opencode-compact
bash install.sh
opencode reload
```

然后关闭并重新打开 OpenCode 终端界面。v2 通常连接后台服务，仅关闭窗口未必重新加载后端；`opencode reload` 会重新读取服务端配置。

**更新插件代码之后**要用 `opencode service restart` 彻底重启后台服务，再重新打开终端界面。后台服务会在插件文件变化时自动重新加载；如果它恰好加载到改了一半的文件，之后 `opencode reload` 仍可能沿用那份过期的模块而报“插件启动失败”（日志里是 `Export named '…' not found`）。重启后台服务可以清掉。

安装器向 `opencode.json(c)` 的 `plugins` 添加本插件**目录**。v2 从目录中的 `server.ts` / `tui.tsx` 分别加载后端和终端入口。安装器同时移除本插件在 `opencode.json(c)`、`cli.json(c)`、旧 `tui.json(c)` 中的重复或 v1 文件入口，保留其他设置、插件和 JSONC 注释，修改前创建备份。

```bash
bash install.sh --check
bash install.sh --uninstall
bash install.sh --config-dir /tmp/opencode-compact-config
```

安装脚本只放行已验证的 OpenCode 版本；其他 2.x 可加 `--allow-untested` 自行验证。SDK 开发依赖仍锁定在 2.0.26。远程连接需要服务端能加载插件；模板位于服务端。桌面和网页界面不需要额外安装，它们发起的压缩由服务端的插件接管。

## v2 实现与边界

1. 插件用 `session.hook("compaction")` 接管所有压缩：读取模板，用 hook 提供的历史生成摘要，再设置 `request.result`。OpenCode 因此跳过自己的模型调用，也不追加自带的摘要模板。
2. 历史以带角色和内容的 JSON 放进生成请求，包含 OpenCode 提供的上一轮 checkpoint。发往模型前去掉附件内容和 providerMetadata，保留文本与工具载荷。模板和历史作为生成请求的任务内容发送。
3. 生成完成后把估算的 token 数写进 `request.result.tokens`，OpenCode 用自己的代码计算费用、记入会话统计并显示在压缩记录上。每次压缩只记一次。
4. 前台压缩（手动或自动）在会话下一次变为空闲时停止生成，所以用 OpenCode 原生中止可以立即停掉摘要请求。后台预生成从一开始就在空闲会话上进行，不装这个监视器。
5. 终端部分只注册 `/undo-compact` 和 `/redo-compact`，直接调用公开接口，不经过后台。`/compact` 是 OpenCode 自己的命令。

需要注意：

- 历史范围由 OpenCode 选择；已被原生裁剪或截断的内容无法恢复。
- OpenCode 可能在摘要旁保留近期消息；摘要的取舍不删除历史数据库。
- 自定义摘要不经过 OpenCode 自带的格式校验和“超限时删减历史”重试，OpenCode 也不再替这次请求重试：超限由本插件的分块恢复处理，临时故障由插件按“出错重试”一节的规则重试。
- 开始后可使用 OpenCode 原生中止；插件退出时会取消尚未完成的生成请求。已完成调用无法撤回。
- 旧版本的 `"review": false` 选项已无作用，留在配置里没有影响。

## 开发验证

```bash
npm ci --ignore-scripts
npm run check
bun scripts/smoke.ts
bun scripts/smoke.ts --auto
bun scripts/smoke.ts --fail
bun scripts/smoke.ts --auto --fail
bun scripts/smoke.ts --overflow
bun scripts/smoke.ts --auto --overflow
bun scripts/smoke.ts --overflow --overflow-fail
bun scripts/smoke.ts --auto --overflow --overflow-fail
bun scripts/smoke.ts --disconnect
bun scripts/smoke.ts --auto --disconnect --overflow
bun scripts/smoke.ts --disconnect --overflow
bun scripts/smoke.ts --disconnect --disconnect-always
bun scripts/smoke.ts --auto --disconnect --disconnect-always
bun scripts/smoke.ts --disconnect --disconnect-cancel
bun scripts/smoke.ts --auto --disconnect --disconnect-cancel
bun scripts/smoke.ts --background
bun scripts/smoke.ts --undo
bun scripts/smoke.ts --compaction-model
bun scripts/smoke.ts --provider-errors
bun scripts/smoke.ts --server-error
bun scripts/smoke.ts --rate-limit
bun scripts/smoke.ts --interrupt
bun scripts/smoke.ts --auto --interrupt
bun scripts/smoke.ts --hold --slow
```

冒烟脚本在隔离的 OpenCode 服务上运行，只连本地假模型，不使用真实会话或 API 凭据。其中所有手动压缩都通过公开接口发起，和终端、桌面、网页的 `/compact` 是同一条路。通过的运行会删除自己的临时目录，失败的运行保留目录以便排查。各项结果见 `VERIFY.md`。

`--provider-errors` 让假模型按智谱、OpenAI、Anthropic、Gemini 的原话和 HTTP 413 各拒绝一次，确认每种都转入分块并完成压缩。`--server-error` 让前两次摘要请求返回 500，确认第三次按退避重试并完成。`--rate-limit` 让前六次摘要请求返回 429，确认 OpenCode 的内部重发和插件的重试两层叠加后仍能完成。两个 `--disconnect-always` 模式要等满 10 次重试，各需约 90 秒。

`--hold` 保留隔离服务和本地假模型，输出 `attach.json` 供真实终端测试：用 `opencode --server <url> --session <id>` 连接，环境变量 `OPENCODE_SERVER_PASSWORD` 取自隔离目录里 `server.log` 的服务密码。`--hold-native` 先停止测试服务，供 `opencode --standalone` 使用同一隔离环境。`--slow` 让每个摘要请求延迟 8 秒返回，便于观察压缩过程中的界面。

核心文件：`src/server.ts`（压缩 hook）、`src/summary.ts`（超限分块与合并）、`src/provider-error.ts`（超限识别，报错文字表照搬自 OpenCode）、`src/retry.ts`（出错重试）、`src/tokens.ts`（用量估算）、`src/prompt.ts`（模板）、`src/tui.tsx`（撤销与恢复命令）、`scripts/install.mjs`（安装器）。
