# Context Loom

面向 AI agent 的本地上下文查看与管理工具，先支持 pi。当前实现 OpenAI Chat Completions HTTP 代理：保持流式转发，响应结束后保存请求、实际转发内容、原始响应及解析后的模型消息。

## 安装到 pi

```sh
pnpm install --frozen-lockfile
pnpm build          # 生成网页资源
pnpm link --global   # 让 `loom` 进入 PATH
loom install pi      # 写入 pi 扩展入口并启动服务
```

`loom install pi` 在 `~/.pi/agent/extensions/context-loom.ts` 写一个受管入口文件（首行标记 `// Managed by Context Loom`），内容只是 re-export 本仓库的 `extensions/pi.ts`。它不改 pi 的 `settings.json`，也不覆盖已有同名非受管文件。设置 `PI_CODING_AGENT_DIR` 可装到其它配置目录。

之后每次启动 pi：扩展在 `session_start` 里探测 `/api/status`，**服务已在跑就直接复用，否则 detached 拉起**，然后才把 `openai-completions` provider 的 baseUrl 换成本地代理。pi 会 await `session_start`，所以不存在“服务还没起来就发请求”的竞态。服务与 pi 生命周期解耦，关掉一个 pi 不影响别的会话；端口被别的程序占用时会明确报错而不是把请求发过去。

```sh
loom start    # 启动服务；已经在跑时直接报出它的端口和 pid，不重复启动
loom status   # 只看在跑的服务身份、面板地址、记录目录，不会启动服务
loom stop     # 停止在跑的服务（先经 /api/status 确认身份，端口被别的程序占用时拒绝动手）
loom restart  # 先停再起，打印被停掉的 pid 和新进程的 pid
loom serve    # 前台跑服务，便于看日志
```

`loom stop` 只停该端口上的 Loom 服务，记录与 pi 扩展都保留；停止时会等进程退出、端口释放后才返回，最多等 5 秒。

## 卸载 pi 接入

运行 `loom uninstall pi`，然后重启 pi。命令仅删除带有本工具管理标记的 `context-loom.ts` 入口；未安装时也会正常结束，同名非受管文件会拒绝删除。与安装一致，支持 `PI_CODING_AGENT_DIR`。

卸载保留其他扩展、pi 设置和历史记录，不启动或停止 Loom 服务，因此不会影响其他仍在使用代理的会话。

## 开发与运行

需要 Node.js 24+、pnpm 11。

```sh
pnpm install --frozen-lockfile
pnpm start
```

默认监听 `http://127.0.0.1:18900`，浏览器打开该地址即可查看。记录写入用户主目录下 `~/.context-loom/`，自动启动日志为该目录的 `service.log`。`LOOM_PORT` 设置端口，`LOOM_DATA_DIR` 设置记录目录；`LOOM_URL` 优先于 `LOOM_PORT`，仅允许不带路径、凭据或查询参数的 `http://127.0.0.1:<端口>`。

网页入口先显示会话列表，点进某个会话后查看该会话的逐次请求。会话名称按 pi 自己的规则取值：在 pi 里重命名过的会话显示那个名字，否则显示首条用户消息（压缩空白、超长截断），两者都没有时才显示会话 ID；名字由扩展在每次请求时随 `x-loom-session-name` 头发给代理，所以中途重命名也会跟着更新。会话页标题右侧再用括号补一次不变的会话 ID（淡色等宽小字，标题本身已是 ID 时不重复），首页卡片则把 ID 放在悬停提示与网址里。会话页不再单列请求列表，改为在内容上方用一张折线图显示该会话每次请求的缓存命中率（宽度铺满内容区；纵轴 0–100% 每 25% 一条参考线并标注刻度；横轴按请求先后标注序号，两端标注首末请求的时间）：每个请求一个空心描边圆点，相邻的已实测请求之间用主题绿折线连接；上游未返回缓存 token 的请求不画点，折线在缺口处断开而不做插值；命中率比上一次有值请求低 5 个百分点以上记为掉点，用暖色实心圆点加同色虚线竖直指向 0% 标出；点选圆点即切换到那次请求，选中的点填充主色并放大；残缺记录的圆点用虚线边框，悬停可看到时间、模型、是否残缺或掉点与 token 数。每次请求分“请求上下文／本次响应”两段展示，并在顶部单列本次请求用量。不进入模型上下文的请求字段（`stream`、`max_completion_tokens`、`prompt_cache_key` 等）不占内容块，合并为页面上方一行“请求参数（不进入上下文）”标记，整行用暖色底与左侧竖条单独配色（`--warn` 系列，与进入上下文的白色内容块区分开）；值过长会截断并可用悬停查看全文。请求上下文按模型实际输入的顺序渲染：**工具定义 → 系统指令（`system`／`developer`）→ 对话**。请求体 JSON 里 `tools` 排在 `messages` 之后，但服务端渲染 prompt 时先放工具定义、再放指令、最后才是对话（Anthropic 明文写出缓存前缀顺序为 `tools, system, messages`；OpenAI 说明 prompt 前几项的顺序由服务端决定），所以页面不能按请求体字段顺序推断；仅当 `system` 消息出现在对话之后时才保留在原来的位置。开头连续的指令消息收在一个可折叠的「系统指令」外层块里（标题显示消息条数与字符总数），展开后仍是逐条消息、每条内部照常分成系统提示词／Skills／MCP／记忆 子块。单条消息内部同样按生成顺序显示：思考 → 正文 → 工具调用——推理产生于回答之前，而部分上游会把 `content` 序列化在 `reasoning_content` 前面，JSON 成员顺序本身没有含义。pi 在部分上游会把思考以 `reasoning_details` 回传并进入后续请求，因此请求上下文里的思考块是真实上下文。这份顺序就是后期编辑与缓存影响计算的基准，见 `docs/context-model.md`。每轮对话的消息按原始顺序切分为内容块，工具定义块里每个工具一个条目、默认折叠、展开后显示描述与参数 JSON。内容块会标出系统提示词、Skills、MCP、插件消息、项目指令、对话、思考、工具调用和工具结果。只有存在明确分段标记的内容才归类，其余正文保留为系统提示词，不按关键词猜测来源。

所有内容块默认折叠：标题行显示类别、字符数和前 100 字预览，点击标题展开，正文显示渲染后的文本（标题、粗体、行内代码与代码块）。同一条消息内先显示思考、再显示正文与工具调用：推理模型的思考产生于回答之前，而 JSON 对象的字段顺序本身没有含义，部分上游会把 `content` 写在 `reasoning_content` 前面。流式响应按首个非空片段的到达顺序重建字段，上游开场发送的空 `content` 占位会被忽略。双击正文切换到原文，再双击切回；整条消息不单独提供原文折叠项。每个内容块有实线边框，切换到原文时边框变虚线，不再附加文字标注。原文取自请求实际携带的内容：内容为分段数组时显示该段的完整 JSON（含括号与字段名），不丢结构。原文视图仍可查看收到的请求、实际转发的请求和原始响应字节。

页面同时显示本次请求的用量：输入 token、输出 token、缓存命中 token 与缓存命中率（命中 token ÷ 输入 token），数值以接口返回的 `usage` 为准，未返回的字段显示“未知”。Chat Completions 只报告缓存总量，不提供命中位置，因此无法据此标记哪一块内容命中了缓存。

缓存命中 token 依次取 `prompt_tokens_details.cached_tokens`、`prompt_cache_hit_tokens`、`cached_read_tokens`、`cached_tokens`，兼容不同上游的字段命名。

记录是否完整由响应内容判断：流式响应收到 `data: [DONE]`、且没有解析失败或上游错误事件，才算完整。pi 收到 `[DONE]` 后往往立刻挂断，而上游可能还开着连接，这种「客户端先关」不会被记成中断；真正在半路断开、上游报错、超出 32 MiB 捕获上限或 HTTP 状态异常，才会标为残缺并写明原因。

上游的前缀缓存以「渲染后的 prompt 前缀」为键，因此会失效的情形包括：模型切换、工具定义的顺序或内容变化、系统提示词变化、历史消息被改写或裁剪、`reasoning_effort` 等会被渲染进 prompt 的参数变化。请求体里顶层字段的书写顺序不会影响缓存；数组顺序（工具定义、消息）才会。本工具只转发原始请求字节、不做改写，因此查看和记录本身不影响命中。

折线图与用量行取自同一份 `usage`，命中率的计算与字段回退规则一致。网页每两秒更新一次；正在查看最新请求时自动跟随新记录，选中旧请求时保留选择。

前后端、扩展和测试使用 TypeScript。`pnpm start` 会先将网页 TS 编译到 `dist/web/` 再启动服务；修改网页 TS 后需重新运行 `pnpm build`。服务端由 Node 原生执行 TS，无运行时第三方依赖。

代理入口为 `/proxy/<encodeURIComponent(上游 base URL)>/chat/completions`。上游 base URL 包含原本的 `/v1` 等前缀，不包含 `/chat/completions`；不支持带凭据、查询参数或 fragment 的 URL。

`x-loom-session` 关联会话，`x-loom-branch` 记录 pi 分支位置；这两个头不会传给上游。没有会话标识的请求各自独立，不猜测归属。

## 存储与边界

- 认证请求头仅用于转发，不落盘。消息正文与响应原文会保存：用户或工具放进正文的敏感内容也会保留。
- 每个请求单独原子写入 JSON；写入失败不阻塞模型响应，`GET /api/status` 返回记录缺失警告。进程退出前仍在写入的记录可能丢失；警告只保留在当前进程内。
- `GET /api/requests` 列出请求，`GET /api/requests/:id` 查看，`DELETE /api/requests/:id` 手动删除。删除一条请求不会清除其他请求快照中重复出现的历史文本。
- 单次请求最大 32 MiB，超限返回 413；响应继续完整转发，但只捕获前 32 MiB，超限明确标记残缺。上游闲置超时为 5 分钟。
- 目前仅支持 Chat Completions JSON/SSE，不支持 Responses、Anthropic、WebSocket 或压缩编码响应。覆盖模型请求中的内容，不捕获 pi 的本地 UI 操作或未发送给模型的日志。
- 编辑、压缩和其他 agent 接入尚未实现。记录中保留 `request` 和 `forwardedRequest`，本阶段两者相同。

## 检查

```sh
pnpm typecheck
pnpm test
pnpm lint
```

测试使用本地模拟上游，不需要真实模型或密钥。

真实 pi 接入验收（先 `pnpm build`）：设置 `PI_CLI` 为已安装 pi 的 JavaScript CLI 入口，运行 `node scripts/e2e-pi.ts`。脚本使用隔离配置、动态端口与模拟上游，验证安装发现、自动启动、PID 复用和落盘；结束时清理它自己的服务与临时目录。
