# Context Loom

[English](../../AGENTS.md) | **简体中文**

## 项目方向

- 面向 AI agent 的上下文管理工具，当前支持 Pi、DeepSeek Harness（DSH）、Hermes Agent、OpenCode、Codex CLI、OpenClaw 与 Google Antigravity，其他 agent 留待以后。
- Pi、DSH、Hermes、OpenCode、Codex CLI、OpenClaw 与 Antigravity 的模型请求通过本地 HTTP 代理、原生 Agent SDK 插件或只读轨迹同步 + 生命周期钩子捕获并在网页查看。Pi 通过扩展接入，DSH 通过 Cordis 组合包接入，Hermes 通过 `hermes_sdk` Python 插件接入，OpenCode 通过 V2 服务端插件（`context-loom/server`）接入，Codex CLI 通过受管 `config.toml` + `SessionStart` 钩子或 `loom wrap codex` 接入，OpenClaw 通过原生 ESM 插件（`openclaw.plugin.json` / `before_model_request` + `llm_input`/`llm_output`）接入，Antigravity 通过原生生命周期钩子插件（`extensions/antigravity/`）与覆盖 CLI / App / IDE 三端的只读 `transcript_full.jsonl` 同步接入；当前支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Interactions。
- TypeScript 是主要语言：服务端、网页交互、扩展和测试均用 TS；HTML/CSS 负责结构与样式，浏览器 JavaScript 是编译产物。
- 当前目标是记录与查看，后续再实现上下文编辑和压缩策略，不提前搭建通用框架。

## 已确定的行为

- 第一版同时提供连续对话视图和逐次请求／响应视图，包含用户输入、模型输出和请求中携带的工具信息。
- 保持 pi 的流式输出；网页可在每次响应结束后更新。
- 记录持久保存在本机，重启可查看，支持手动删除；不保存认证密钥。
- 记录失败时继续转发，明确提示记录缺失，不把残缺记录显示成完整历史。
- 未来编辑和压缩须保留原始版与修改版，支持对比；原始版指代理收到的内容，修改版指实际转发的内容。
- 修改只在代理侧生效，不写回 pi 的本地会话。编辑先存草稿，点击应用后从下一次模型请求生效，已发送请求不受影响。
- 每次请求关联实际使用的版本和对应响应；压缩效果需要验证，不假定信息或回答质量无损。

## 协作方式

- 主要通过 AI agent 开发：用户决定目标与取舍，agent 负责实现、验证和说明结果。明确的开发任务可直接推进，无需逐次申请编辑权限。
- 使用中文沟通；重要设计先讲清方案与代价，普通实现细节由 agent 决定。
- 优先简单实现和已有能力，少依赖；按可验收的小步推进，不做无关重构，不擅自移动用户文件。
- 修改前阅读相关代码，完成后执行与改动相称的验证；报告改了什么、验证结果和未解决的问题，不把未执行的检查说成通过。

## Git 与提交规则

- **提交粒度**：一个可独立验收、回退的功能或修复一个 commit，相关实现、测试和文档一起提交。无关改动分开；大功能按可工作的增量拆分，不按文件或开发轮次机械拆分。
- **提交时机**：完成实现并通过相关检查后直接提交，按可独立验收的功能或修复合理分批。
- **提交范围**：提交前检查工作区和暂存区 diff，按明确路径暂存，只包含当前任务的改动；不夹带用户已有修改、密钥、本地配置、运行记录或数据集。
- **提交信息**：使用 `type(scope): 具体改动`，scope 可省略，例如 `feat(proxy): 保存模型请求与响应`。常用类型为 feat、fix、refactor、test、docs、build、ci、chore；正文仅在必要时补充原因和验证结果，不添加 AI 署名。
- **远程推送**：必须先让用户审核待推送的提交、改动摘要和验证结果。默认由用户推送；只有用户明确批准并要求 agent 推送时才执行。允许 commit 不代表允许 push，审核通过也不自动代表授权代推。
- **历史保护**：未经明确授权，不 amend、rebase、reset 或强制推送，不丢弃用户改动。

## 变更日志规范（CHANGELOG.md）

- **格式对齐 Pi**：`CHANGELOG.md` 会被 Pi 客户端在更新后自动展示于「Extension Updates」，也会被 `.github/workflows/release.yml` 自动抽取为 GitHub Release 说明。顶部保留 `## [Unreleased]`，已发布版本使用 `## [x.y.z] - YYYY-MM-DD`（版本号与 `package.json` 一致）。
- **分类小节**：使用英文书写、面向用户说明影响，按需包含以下四类小节（无内容的小节省略）：
  - `### New Features`：重点新功能，采用 `- **Bold title**: 简明说明` 格式；
  - `### Added`：新增命令、选项、接口或能力明细；
  - `### Changed`：已有行为、界面或流程调整；
  - `### Fixed`：缺陷修复与稳定性改进。
- **更新时机**：完成用户可感知的功能、修复或行为变更时，同步在 `## [Unreleased]` 下补充条目（纯内部重构或测试微调可省略）；发版执行 `npm version patch/minor/major` 时，`scripts/sync-version.ts --changelog` 会自动将非空的 `## [Unreleased]` 晋升为 `## [x.y.z] - YYYY-MM-DD` 并在顶部保留新的 `## [Unreleased]`。

## 文档国际化规则

- **英文为主文档**：`README.md`、`AGENTS.md`、`CONTRIBUTING.md` 与 `docs/**/*.md` 为英文主文档；`README.zh-CN.md` 与 `docs/zh-CN/**/*.md` 保留完整简体中文版。
- **一一配对**：`docs/` 下每篇英文文档在 `docs/zh-CN/` 同相对路径下均有对应中文文档（含 `docs/benchmarks/` → `docs/zh-CN/benchmarks/`）。共用截图与基准 `.json` 数据保持单一真源，不复制。
- **语言切换栏**：所有文档在 H1 下方第一行放置切换栏，如英文侧 `**English** | [简体中文](docs/zh-CN/AGENTS.md)`、中文侧 `[English](../../AGENTS.md) | **简体中文**`，`docs/` 与 `docs/benchmarks/` 使用对应的相对路径。
- **双语同步修改**：修改文档内容时在同一提交中同步更新中英文配对文件；两侧标题数量、数字、公式、SQL/HTTP 标识符与互链保持一致。
- **校验**：运行 `pnpm docs:check` 校验文件配对、相对链接、语言切换栏、英文文档无中文残留及标题数量一致。
