# 补齐原生的超限识别与重试策略（2026-12-26）

在 OpenCode v2.6.7 验证，插件 SDK 依赖保持 2.0.26，版本仍为 0.3.0。起因：只要插件在 `compaction` hook 里设置了 `request.result`，OpenCode 就跳过自己之后的全部处理（`packages/core/src/session/compaction.ts` 的 `deliver`），包括缩减历史、请求重试、输出校验。此前插件只补了一部分：超限只认 5 种写法，重试只对断连做两次。本次按原生规则补齐，只改请求出错之后的处理，正常压缩的结果不变。

- 改动前的实测（真实插件 + 假模型返回各家报错）：智谱 `Prompt 超长`、Anthropic “input length and `max_tokens` exceed context limit”、Gemini “input token count exceeds the maximum…”、HTTP 413 都认不出，压缩直接失败；HTTP 500 一次都不重试。
- `npm run check`：类型检查通过，51 个测试通过（上一节 44 个）。新增覆盖：三张报错文字表；退避节奏 2、4、8、10…秒，采纳服务商的等待时间，上限 15 分钟；哪些类别重试、哪些只发一次；额度用完的英文和中文写法不重试；证书错误不重试；重试上限 10 次；重试的请求文字不变；用量只记成功的那一次；分块和合并各自重试、不重做已完成的部分；断连恢复后再遇超限仍转分块；退避等待中取消立即停止；重试计入 64 次调用上限。
- 超限识别（`src/provider-error.ts`）：三张表用程序与 `packages/ai/src/provider-error.ts`（v2.6.7）逐条比对——超限 33 条、过大 11 条、排除 7 条，顺序一致、无缺漏；内联的 `400/413 (no body)` 规则相同。另加一条 Anthropic “input length … exceed context limit” 的写法，并把 HTTP 413 直接算作过大。加这一条的原因：原生靠错误代码 `request_too_large` 识别，插件拿到的错误里没有代码。
- 插件收到的错误对象（实测）：`Generate.ProviderRequestError`，带 `reason`、`status`、`retryAfterMs`、`message`。`reason` 的取值和 `packages/core/src/generate.ts` 第 667–678 行的映射一致：超限和过大都是 `invalid_request`；额度用完和限流都是 `rate_limit`；输出无法解析是 `provider`。没有 HTTP 细节的请求错误是 `Generate.InvalidRequestError`，不带 `reason`。
- 重试（`src/retry.ts`）：照搬 `packages/core/src/model-retry.ts`——从 2 秒起翻倍、单次最长 10 秒、最多重试 10 次，与服务商给的等待时间取较大者，上限 15 分钟。限流、过载、服务端错误、断连重试；认证失败、请求被拒、内容拦截不重试；`rate_limit` 类别里按文字认出额度用完的不重试，`provider` 类别里认出证书错误的不重试。
- `bun scripts/smoke.ts` 共 23 个模式，全部在最终代码上通过：默认、`--auto`、`--fail`、`--auto --fail`、`--overflow`、`--auto --overflow`、`--overflow --overflow-fail`、`--auto --overflow --overflow-fail`、`--disconnect`、`--auto --disconnect --overflow`、`--disconnect --overflow`、`--disconnect --disconnect-always`、`--auto --disconnect --disconnect-always`、`--disconnect --disconnect-cancel`、`--auto --disconnect --disconnect-cancel`、`--background`、`--undo`、`--compaction-model`、`--provider-errors`、`--server-error`、`--rate-limit`、`--interrupt`、`--auto --interrupt`。其中 `--disconnect --overflow` 以前也跑过但没有列进清单。
- `--provider-errors`：五个新会话，假模型分别按智谱、OpenAI Responses、Anthropic、Gemini 的原话和 HTTP 413 拒绝。每种都是整段历史的请求被拒绝恰好一次，随后 2 次分块、1 次合并，压缩记录完成且摘要是插件生成的，没有出现原生模板。
- `--server-error`：前两次摘要请求返回 500，第三次成功。共 3 次请求，耗时 6045 毫秒（退避 2 + 4 秒），三次请求文字相同，压缩记录完成，用量等于成功那一次的估算，下一轮对话收到摘要。
- `--rate-limit`：前六次摘要请求返回 429（`retry-after: 1`）。实测共 7 次请求、耗时 22581 毫秒，压缩完成。请求数多于插件自己的 2 次调用，是因为 OpenCode 在插件的每次调用内部，对被限流的请求还会再发最多 3 次（`ModelRetry.retryOneShot`，`packages/core/src/generate.ts` 第 198 行，上一轮探针实测单个 429 被请求 4 次、约 13 秒）。与两次实测相符的拆分是：第一次调用发出 4 次后失败，插件等 2 秒，第二次调用发出 3 次后成功。持续限流时按此推算最多 44 次请求、约 4 分钟才放弃；这个上限没有实测到结束。
- `--disconnect --disconnect-always`、`--auto --disconnect --disconnect-always`：各 11 次请求（原来 3 次），分别用时 85 秒和 86 秒；没有成功的压缩记录，历史保留，手动压缩的失败记录带原因。
- 与原生重试相比做不到的：额度用完只能按报错文字区分，区分不了的当限流重试；看不到超时，没有“超时最多重试 3 次”的限制；主机解析不到、没有路由这类网络错误没有单独的一小时预算；没有随机抖动；看不到 `x-should-retry` 响应头；模型输出无法解析时会当作服务端错误重试（原生不重试）。
- 保持现状的两处：失败记录里的报错文字仍带 OpenCode 内部的调用栈（`session/runner/llm.ts` 第 203 行用 `Cause.pretty` 生成，上一轮实测五种抛错写法结果相同）；摘要被模型截断时发现不了。
- 升级后的一次失误，记下来免得重复：后台服务（`opencode-cli serve --service`）从 12-25 10:21 一直在运行，并在插件文件变化时自动重新加载。它加载到了改到一半的状态（`retry.ts` 已删掉旧导出，`summary.ts` 还在导入它），之后同一进程里的 `opencode reload` 一直报 `Export named 'CONNECTION_RETRY_DELAYS' not found`，共 174 次。当前源码里没有这个名字，23 次冒烟测试的新进程加载都正常。用 `opencode service restart` 重启后台服务后，`opencode api plugin.list` 显示 `evan.compact` 的状态为 `active`，新进程里没有失败记录。README 的安装一节已补上这一点。
- 真实终端测试本次没有重做：改动不涉及终端界面。

全部使用本地假模型和隔离会话，没有使用真实凭据或用户历史。未验证：v2.6.7 以外的运行时；真实服务商的报错文字（各家写法取自 OpenCode 源码里的表，用假模型原样返回）；持续限流到放弃的总时长。

---

以下为旧版本的验证记录。其中“断连重试”一节描述的“最多重试两次、分别等待 2 秒和 5 秒”已被 2026-12-26 的规则取代。

# 后台接管所有压缩（2026-12-25）

在 OpenCode v2.6.7 验证，插件 SDK 依赖保持 2.0.26。包名改为 `opencode-compact`，版本 0.3.0。移除了表单、进度栏、摘要质检和“传入压缩要求”，去掉了四个只供终端界面使用的开发依赖。

- `npm run check`：类型检查通过，44 个测试通过。覆盖：手动、自动、后台三种来源都使用插件模板和 OpenCode 选定的模型；用量估算等于全部已完成请求与回复的估算之和，失败和放弃的调用不计入；空摘要、模型错误、模板缺失都带着原因失败且不留下结果；自定义模板路径每次重新读取；前台压缩在会话空闲时停止生成，后台预生成不等待空闲，读不到历史时照常生成；撤销与恢复的边界。超限分块、断连重试的测试随返回值结构调整后保留。
- `bun scripts/smoke.ts` 共 19 个模式，全部通过：默认、`--auto`、`--fail`、`--auto --fail`、`--overflow`、`--auto --overflow`、`--overflow --overflow-fail`、`--auto --overflow --overflow-fail`、`--disconnect`、`--auto --disconnect --overflow`、`--disconnect --disconnect-always`、`--auto --disconnect --disconnect-always`、`--disconnect --disconnect-cancel`、`--auto --disconnect --disconnect-cancel`、`--background`、`--undo`、`--compaction-model`、`--interrupt`、`--auto --interrupt`。
- 手动压缩现在通过 `client.session.compact` 发起，与终端、桌面、网页的原生 `/compact` 是同一条路：恰好一次摘要请求，不含原生模板和“用户提示”段落，使用会话模型。压缩记录上的用量与估算值逐项相等，会话总量恰好增加这一笔。在空闲会话上发起的手动压缩没有被“会话空闲即取消”的监视器中止。
- 失败：压缩记录为失败状态，原因包含假模型返回的文字；只有一次请求，没有回退到原生模板；原始历史保留，随后可以重新压缩。自动压缩失败时停止执行，不写入成功记录。
- `--compaction-model`：配置了 compaction agent 的模型时，摘要请求发往该模型及其端点，会话模型不变。
- `--interrupt`、`--auto --interrupt`：摘要请求延迟 8 秒，期间调用原生中止；假模型观察到请求被取消，没有成功的压缩记录，历史保留。
- `--background`：后台预生成的请求使用插件模板，不产生压缩记录，被阻塞期间的新消息照常完成。
- `--undo`：暂存回退再取消后对话逐字恢复；再次回退并发送新消息后，模型收到回退前的历史，此时 `/redo-compact` 被拒绝且不改动对话。
- 真实 110×32 PTY（`--hold --slow` 隔离服务 + `opencode --server`）：输入 `/compact` 时，命令列表里是原生的 Compact session，另有 `/undo-compact`、`/redo-compact`。回车后只有 OpenCode 原生的压缩动画，没有表单、进度条或提示文字。完成后一行为 `Compaction · 491 in · 23 out`，下接摘要。`/undo-compact` 提示“已回退到压缩前”，`/redo-compact` 提示“已取消压缩回退”并恢复压缩行。Ctrl+X C 直接触发原生压缩。服务端核对：一条已完成的压缩记录，用量 491/23，会话总量从 200/30 增加到 691/53，没有待确认的回退。
- 用量估算的依据：用 OpenAI 的 o200k、cl100k 和 Anthropic 的分词器，对中文说明文、中英混合文本、英文、代码和 JSON 计数。OpenCode 的字符数 ÷ 4 对中文和混合文本低估 2.4 至 3.8 倍；中文字按 1 个 token、其余按 4 个字符计之后，中文和混合文本的误差在 −26% 到 +11% 之间，英文和代码的结果不变。GLM、MiniMax 没有公开的本地分词器，没有测。
- 与原生的两处差别：压缩进行中没有实时摘要文字，因为插件接口只能订阅事件、不能发送；用量是估算值，因为 `generate.text` 只返回文本。OpenCode 的会话级 `session.generate` 能带回真实用量，但它会把整个会话的上下文和工具定义一起发给模型，用量也记在别的名目下，所以没有采用。

全部使用本地假模型和隔离会话，没有使用真实凭据或用户历史。未验证：v2.6.7 以外的运行时；真实模型下的摘要质量；桌面端压缩时的实际画面，按源码推断与终端相同；GLM、MiniMax 分词器下的估算误差。另外，`opencode.json` 里已有的 `"review": false` 不再有任何作用，留在配置里没有影响。

---

以下为旧版本的验证记录。其中表单、进度栏、摘要质检和“传入压缩要求”相关的内容在 2026-12-25 已移除，保留下来只作历史参考。

# 摘要质检、压缩回退与后台预生成（2026-12-25）

在 OpenCode v2.6.7 验证，插件 SDK 依赖保持 2.0.26。安装脚本的版本门禁由 2.0.26 改为 2.6.7；README 补充 smoke 模式和后台预生成说明。

- `npm run check`：类型检查通过，72 个测试通过。本批新增覆盖：质检通过、带评价重写、持续退回、无效质检不能提交、格式错误后对同一份摘要补做质检、带围栏的明确通过只需一次调用、局部修订、空白或矛盾的修订不予接受、修订时保留已核对的引文；质检使用会话模型，`review: false` 时手动和自动都不调用质检，前台质检失败停止进度且不提交自动摘要；发往模型的历史剥离附件内容和 providerMetadata，保留文本与工具载荷；回退定位最近一次已完成的压缩，非压缩回退不予恢复；安装器重复安装和迁移时保留已有注册项的 options；后台摘要不发布进度、后台失败不闪现失败状态、空闲事件使遗留的运行记录不再计入进度；质检阶段的进度文案。
- `bun scripts/smoke.ts`（手动非空、空白）、`--auto`、`--auto --fail`、`--overflow`、`--auto --overflow`、`--overflow --overflow-fail`、`--auto --overflow --overflow-fail`、`--progress`、`--auto --progress` 和六个 `--disconnect` 变体：全部通过，行为与下面 11-05、11-07 两节的记录一致。
- `--no-review`：没有任何质检调用。`--review-edit`：质检模型的局部修订作为最终摘要提交。`--review-format`：首次质检回复不是有效 JSON 时，对同一份摘要补做一次质检，没有重新生成，围栏内的 JSON 可以读取。`--auto --review-reject`：自动压缩的摘要连续三次被退回后停止执行，不写入成功压缩记录，进度为失败终态，之后仍可手动压缩。
- `--quality-undo`：摘要被退回后带着质检评价重写，质检使用界面提交的模型；暂存回退再取消后，对话逐字恢复；再次回退并发送新消息后，模型收到的是回退前的历史，压缩后的消息不再出现，此时 `/redo-compact` 被拒绝且不改动对话。
- `--background`：后台摘要请求经插件发出，进行中和结束后都没有前台进度，也不产生压缩记录；摘要被阻塞期间发送的新消息照常完成，不等待后台摘要。
- 修复的问题：原先所有非手动摘要都安装"会话空闲即取消"的监视器，而后台预生成在空闲边界触发，`session.wait` 立即返回，摘要在请求到达模型前就被中止。v2.6.7 上 `--background` 因此稳定失败，服务日志为 `background compaction failed … AbortError`。现在只有前台自动压缩安装该监视器；后台摘要仍登记在释放列表里，插件释放时照常取消。"后台摘要不等待会话空闲、也不被空闲取消"的单元测试在修复前以 AbortError 失败；"前台自动摘要在运行停止时仍被取消"防止回归。
- 真实 110×32 PTY（`--hold` 隔离服务 + `opencode --server`）：Ctrl+X C 打开表单；Ctrl+S 以空要求压缩并提示"压缩完成"；`/undo-compact` 提示"已回退到压缩前"，`/redo-compact` 提示"已取消压缩回退"；无可恢复时 `/redo-compact` 提示"没有可恢复的压缩回退"；`/compact` 和 `/summarize` 都能打开表单，Esc 关闭。`--hold --slow` 下，输入框上方显示活动条、"模型正在生成摘要"、每秒递增的已耗时和"剩余时间暂无法估计"，结束后显示"摘要已生成"；压缩期间输入的文字逐字进入输入框。

全部使用本地模拟模型和隔离会话，没有使用真实提供商凭据或用户历史。未验证：预生成的后台摘要之后是否被正式压缩复用；v2.6.7 以外的运行时上的质检、回退和后台预生成；质检阶段在真实终端中的进度文案（模拟模型的质检响应即时返回，进度轮询捕捉不到）；表单的 Ctrl+C 清空、Ctrl+Z 撤销、Ctrl+E 外部编辑器（本批未改动这些代码，沿用下面 10-11 节的记录）。另外，自动压缩失败后 v2.6.7 的历史里仍留有原生的 running 记录（smoke 输出 `NATIVE RUNNING RECORD AFTER FAILURE true`）；插件的进度判定以之后的空闲事件为准，该用例中断言了进度为失败终态且随后可以手动压缩。

---

# 压缩断连重试（2026-11-07）

在 OpenCode v2.2.6 验证，插件 SDK 依赖保持 2.0.26。

- `npm run check`：类型检查通过，52 个测试通过。覆盖断连识别、同一请求两次重试与 2/5 秒退避、持续失败停止、已完成分段不重做、合并独立重试、重试后超限转分块、认证错误停止、取消中断等待、重试计入 64 次调用上限，以及进度状态清除。
- `bun scripts/smoke.ts --disconnect`：隔离 OpenCode + 本地 HTTP 代理，真实截断已开始输出的 SSE 响应；通过真实 RPC 读到重试倒计时，恰好一次重试成功。请求保持界面提交的提供商和模型，空提示仍不包含用户提示区块；不完整响应未写入摘要，后续对话收到完整 checkpoint。
- `--auto --disconnect --overflow`：自动压缩先触发分段，第一段成功后第二段断连；只重试第二段，之前的成功请求不重复，最终合并并继续对话。
- `--disconnect --disconnect-always` 和 `--auto --disconnect --disconnect-always`：持续截断响应，初次调用加两次重试后停止，进度结束为失败，原始历史仍在，没有成功压缩记录。
- `--disconnect --disconnect-cancel` 和 `--auto --disconnect --disconnect-cancel`：在重试等待中调用 OpenCode 原生中止；越过原定重试时刻后仍只有一次失败请求，没有提交部分摘要。

全部使用本地模拟模型和隔离会话，不使用真实提供商凭据或用户历史。此验证覆盖连接中断后的恢复流程，不代表修复了外部网络链路。重试可能产生额外费用；不修改 OpenCode 源码、模型选择或压缩模板。

---

# 主界面压缩进度（2026-11-05）

在 OpenCode v2.2.5 验证，插件 SDK 依赖保持 2.0.26。

- `npm run check`：类型检查通过，43 个测试通过。新增进度按会话隔离、旧任务不能覆盖新任务、终态冻结耗时并过期、阶段与有效分块计数、展示异常不影响摘要、手动及自动实时状态、失败状态测试。
- `bun scripts/smoke.ts --progress` 和 `--auto --progress`：隔离服务中阻塞模拟摘要响应，通过真实 RPC 读取正在生成的状态、稳定的起始时间，放行后读取摘要生成完成及结束时间。
- `bun scripts/smoke.ts --overflow`、`--auto --overflow --overflow-fail`：超限恢复成功及自动分块失败保留历史的回归通过。
- 真实 110×32 PTY，使用 `--hold --slow`：Ctrl+X C 打开表单、Ctrl+S 返回主界面；输入框上方显示活动条、生成阶段、递增耗时及剩余时间未知。状态栏显示期间输入并发送新消息成功，压缩完成后该消息带最终摘要进入后续模型请求；显示“摘要已生成”并停止计时，随后状态栏消失。

进度在摘要生成结束时完成，不等待后续排队对话结束。未修改主模板、分块策略或 OpenCode 源码。仅使用本地假模型和隔离会话。

---

# 上下文超限分块恢复（2026-10-22）

在 OpenCode v2.1.2 验证，插件 SDK 依赖保持 2.0.26。

- `npm run check`：类型检查通过，36 个测试通过。新增完整历史覆盖及非重叠字符范围、按轮次切分、超长单消息及 Unicode 边界、多层合并、原文匹配与逐字保留、非超限错误、取消、中途失败、不可再分、摘要不缩短、共享要求过长、64 次调用上限测试。
- `bun scripts/smoke.ts --overflow`：真实隔离 OpenCode + 本地模拟提供商按请求长度返回超限；手动压缩递归拆分后合并，仅写入一个成功摘要，并继续后续对话。每阶段都使用界面传入的新模型及本次要求。
- `bun scripts/smoke.ts --auto --overflow`：自动触发同一恢复流程，每阶段均无用户提示区块，成功合并并继续执行。
- `bun scripts/smoke.ts --overflow --overflow-fail` 和 `--auto --overflow --overflow-fail`：第二个成功进入生成的分块返回其他错误；原始用户历史仍在，没有成功压缩记录，也没有继续合并。自动路径停止执行。
- `bun scripts/smoke.ts` 和 `--auto`：普通手动非空、空白，以及自动压缩回归通过；未超限仍一次生成。

这批测试使用本地假模型、隔离历史及配置，没有使用用户真实会话或提供商凭据。验证的是调用流程与数据保留边界，不能代替真实模型的摘要质量评估。测试服务在结束时清理。主模板与 TUI 未修改；新增 `prompts/fragment.md`、`prompts/merge.md` 为阶段说明。

---

# 手动压缩使用界面当前模型（2026-10-13）

在 OpenCode v2.0.28 验证，插件 SDK 依赖保持 2.0.26。

- `npm run check`：类型检查通过，23 个测试通过。覆盖提供商、模型、推理档位传递，切换失败时不压缩且可重试，自动压缩不使用排队手动请求的模型。
- `bun scripts/smoke.ts --model-switch`：隔离服务中，会话先使用 `mock/test`，不发送普通消息也不预先切换会话，直接携带 `selected/replacement` 压缩。仅一次摘要调用，实际请求模型为 `replacement`，端点为新提供商的 `/selected/v1/chat/completions`；压缩完成，会话模型同步更新。
- `bun scripts/smoke.ts --auto`：自动压缩及后续 agent 接续正常。
- 真实 110×32 PTY：模型选择器搜索 Selected fixture，确认默认档位，直接 Ctrl+X C 打开本插件表单，留空并 Ctrl+S。界面提示压缩完成，本地模拟模型记录为普通对话 `test`、自定义压缩 `replacement`；中间没有发送普通消息。

所有模型调用均使用本地模拟提供商和隔离测试会话，没有发送用户真实对话或使用真实模型凭据。已有 OpenCode 需执行 `opencode reload` 并重开终端界面，以加载服务端和 TUI 两侧修改。

---

# 自动压缩接管验证（2026-10-12）

当前行为取代下面迁移记录中“自动压缩不使用自定义模板”的历史结论。

- `npm run check`：类型检查通过，20 个测试通过，0 失败。
- `bun scripts/smoke.ts --auto`：真实 OpenCode v2.0.26 在模拟高 token 用量下自动触发；恰好一次自定义摘要调用，不含用户提示区块或原生摘要模板；完成记录保留 auto 原因，后续 agent 调用收到自定义 checkpoint 并继续执行。
- `bun scripts/smoke.ts --auto --fail`：模拟模型拒绝；不写入成功压缩记录，不回退默认摘要，不继续执行后续模型调用。
- `bun scripts/smoke.ts`：手动非空、空白输入回归通过。
- 单元验证自动记录创建前后的分支、排队手动提示不被自动压缩消耗、其他手动入口不变、空摘要和模板缺失失败、插件释放时取消正在生成的自动摘要。

自动压缩不弹表单；保持 OpenCode 原有触发阈值与 auto 开关。模板正文和终端外观未改动。接口统计及重试限制见 README。

---

# v2.0.26 迁移验证（2026-10-11）

- `npm run check`：TypeScript 通过；16 个测试通过，0 失败。
- `bun scripts/smoke.ts`：隔离 OpenCode v2.0.26 服务 + 本地模拟模型；非空与空白输入各一次自定义调用，原生压缩记录成功；请求不含 v2 固定摘要模板，空白输入不含用户提示部分。
- `bun scripts/smoke.ts --auto`：模拟高 token 用量触发真实自动压缩；原生自动压缩成功，未使用自定义模板。
- `bun scripts/smoke.ts --fail`：模型拒绝自定义请求后返回具体错误；没有回退到默认摘要或额外模型调用。
- 真实 PTY `opencode --server ... --session ...`：/compact 打开单输入框；Esc 保存再打开恢复；Ctrl+C 后 Ctrl+Z 恢复内容；Ctrl+S 回主窗口并成功压缩；末行 ↓ 选中唯一按钮，Enter 在空白输入下成功压缩。
- 真实 PTY `opencode --standalone --session ...`：Ctrl+X C 打开表单；Ctrl+E 外部编辑器回填中文和换行；Ctrl+S 压缩成功，模型请求包含编辑器输入。
- 安装器测试：v1 文件入口迁移、v2 目录入口、JSONC 注释和其他插件保留、重复安装、卸载、双扩展名配置，以及无效配置下不部分写入。

已修复 v2 `dialog.show` 重置尺寸造成按钮超出终端的问题：表单挂载后设置大尺寸、居中展示。

真实终端测试使用 110×32 字符窗口。集成测试使用假模型，不代表真实模型的摘要质量测试；未使用用户凭据或真实对话。

v2 `generate.text` 的统计、结束原因和原生重试限制见 README。模板正文未因迁移而修改。
