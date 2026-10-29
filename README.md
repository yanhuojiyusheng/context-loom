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
loom status   # 查看在跑的服务身份、面板地址、记录目录
loom serve    # 前台跑服务，便于看日志
```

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

网页入口先显示会话列表，点进某个会话后查看该会话的逐次请求。每次请求分“请求元数据／请求上下文／本次响应”三段展示：请求上下文按收到的原始顺序切分为内容块，标出系统提示词、Skills、MCP、插件消息、项目指令、对话、思考、工具调用和工具结果；工具定义属于请求元数据，不混入消息顺序。只有存在明确分段标记的内容才归类，其余正文保留为系统提示词，不按关键词猜测来源。

内容块默认显示渲染后的文本（标题、粗体、行内代码与代码块），双击该块切换到原文，再双击切回；整条消息不单独提供原文折叠项。每个内容块有实线边框，切换到原文时边框变虚线并标注“当前为上下文的原文”。原文取自请求实际携带的内容：内容为分段数组时显示该段的完整 JSON（含括号与字段名），不丢结构。原文视图仍可查看收到的请求、实际转发的请求和原始响应字节。

页面同时显示本次请求的用量：输入 token、输出 token、缓存命中 token 与缓存命中率（命中 token ÷ 输入 token），数值以接口返回的 `usage` 为准，未返回的字段显示“未知”。Chat Completions 只报告缓存总量，不提供命中位置，因此无法据此标记哪一块内容命中了缓存。

网页每两秒更新一次；正在查看最新请求时自动跟随新记录，选中旧请求时保留选择。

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
