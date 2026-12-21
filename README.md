# Context Loom

面向 AI agent 的本地上下文查看与管理工具（当前支持 [pi](https://github.com/earendil-works/pi)）。通过本地 HTTP 代理转发 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 和 Google Interactions 请求：保持流式转发，响应结束后在本机持久化保存请求、实际转发内容、原始响应及模型消息，并在网页中查看上下文、差异、缓存命中、费用统计，以及在代理侧按草稿预览并应用上下文编辑。

## 核心能力

- **透明本地代理**：默认零改写转发模型请求，不保存认证密钥；支持流式 SSE，记录失败时继续转发并明确提示。
- **Pi 扩展自动接入**：支持通过 `pi install npm:context-loom` 一键安装，自动复用或拉起本地服务；服务不可用时自动回退直连原上游，离线请求写入本地临时存档并在恢复后补录。
- **Pi 历史只读同步**：定期只读扫描本地 Pi 会话 JSONL，还原分支与历史请求，同时提供「编辑模式 · 当前上下文」实时视图。
- **代理侧上下文编辑**：支持消息与工具块删改、占位精简、思考剥离、插入消息与预设规则；先存草稿并预览 Token 节省与前缀缓存影响，点击应用后从下一次请求生效，保留原始版与转发版对比，不写回 Pi 本地会话。
- **上下文与用量视图**：按工具定义 / 系统指令 / 对话轮次分块展示、支持前后文差异高亮、缓存命中率与上下文大小折线图、Token 分布与费用计算。
- **本机持久化存储**：基于 SQLite（WAL + FULL，差分快照与正文分块复用），默认保存在 `~/.context-loom/`。

## 快速开始（安装到 Pi）

环境要求：**Node.js 24+**。

### 方式一：通过 Pi 包管理器安装（推荐）

```sh
pi install npm:context-loom
```

或仅单次会话试用（不写入配置）：

```sh
pi -e npm:context-loom
```

安装后启动 Pi 即可自动拉起本地服务，浏览器打开 `http://127.0.0.1:18900` 查看。卸载执行 `pi remove npm:context-loom`。

### 方式二：从源码安装（开发 / 使用全局 `loom` CLI）

需要 **pnpm 11**（确保 pnpm 全局命令目录在 `PATH` 中）：

```sh
pnpm install --frozen-lockfile
pnpm build            # 编译网页资源到 dist/web/
pnpm add --global .   # 让 `loom` 命令进入 PATH
loom install pi       # 写入 Pi 扩展入口、启动服务并调度历史同步
```

安装完成后重启已在运行的 Pi，浏览器打开 `http://127.0.0.1:18900` 即可查看。

如需卸载受管 Pi 接入（保留历史数据与 Pi 设置，不停止服务）：

```sh
loom uninstall pi
```

## 常用命令

| 命令                                                    | 说明                                                                                            |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `loom start`                                            | 启动后台服务（已在运行时报告端口与 PID）                                                        |
| `loom status`                                           | 查看服务状态、记录目录与文件占用合计（不启动服务）                                              |
| `loom stop`                                             | 核对身份后优雅停止服务（排空在途响应与写入队列）                                                |
| `loom restart`                                          | 先停再起，打印原 PID 与新 PID                                                                   |
| `loom serve`                                            | 前台运行服务，便于查看日志（支持 `LOOM_PORT=0`）                                                |
| `loom logs`                                             | 实时查看启动、保存、直连与补录诊断日志（支持 `--source`、`--since`、`--id`、`--json`、`--raw`） |
| `loom backup <file>`                                    | 停服时执行 `VACUUM INTO` + 完整性校验并原子发布整库备份                                         |
| `loom prune --before <日期> \| --keep <n>`              | 停服时预览或清理（加 `--confirm`）旧已结束记录                                                  |
| `loom storage report \| backups \| migrate \| rollback` | 查看存储占用、旧 schema 离线迁移与回退管理                                                      |
| `loom install pi` / `loom uninstall pi`                 | 安装或卸载受管 Pi 扩展入口                                                                      |

## 常用环境变量

| 变量                   | 默认值                   | 说明                                                              |
| ---------------------- | ------------------------ | ----------------------------------------------------------------- |
| `LOOM_PORT`            | `18900`                  | 本地回环监听端口（`loom serve` 支持 `0`）                         |
| `LOOM_URL`             | `http://127.0.0.1:18900` | 优先于 `LOOM_PORT`，仅允许无路径/凭据的 `http://127.0.0.1:<端口>` |
| `LOOM_DATA_DIR`        | `~/.context-loom`        | SQLite 数据库、日志与临时存档目录                                 |
| `PI_CODING_AGENT_DIR`  | `~/.pi/agent`            | Pi 配置目录（影响扩展安装位置与默认历史同步目录）                 |
| `LOOM_PI_SESSION_DIRS` | —                        | 额外 Pi 会话同步根目录，按平台路径分隔符分隔（`:` / `;`）         |
| `LOOM_PI_TEMP_DIR`     | 系统临时目录             | 标记「Pi 临时目录」来源的自定义绝对路径                           |
| `LOOM_QUEUE_MAX_BYTES` | `268435456`（256 MiB）   | 内存写入队列字节上限（非负整数，重启生效）                        |
| `LOOM_QUEUE_MAX_ITEMS` | `1024`                   | 内存写入队列条数上限（非负整数，重启生效）                        |

## 平台支持

| 平台                         | 状态                                                                     |
| ---------------------------- | ------------------------------------------------------------------------ |
| Linux x86_64 / ARM64         | 支持（CI 覆盖 `ubuntu-latest` 与 `ubuntu-24.04-arm`）                    |
| Windows x64 / ARM64          | 支持（CI 覆盖 `windows-latest`；需 NTFS，FAT/exFAT 上 `dev:ino` 不可靠） |
| macOS x86_64 / Apple Silicon | 支持（CI 覆盖 `macos-latest`）                                           |

## 开发与检查

前后端、扩展与测试均使用 TypeScript，无服务端或前端框架；运行时依赖仅 `gpt-tokenizer` 与 `image-size`。修改 `web/` 下 TS 后需重新执行 `pnpm build`。

```sh
pnpm start       # 构建网页并启动服务
pnpm typecheck   # 类型检查（服务端 + 网页）
pnpm lint        # Biome 代码检查
pnpm test        # 并行运行测试（默认精简输出，加 `-- -v` 查看完整日志）
pnpm test:pi     # 真实 Pi 端到端验收（需联网安装固定版本 Pi，或设置 PI_CLI）
```

常规测试使用本地模拟上游，不需要真实模型或 API 密钥。

## 详细文档

- **接入与使用**
  - [Pi 接入、离线补录与历史同步](docs/pi-integration.md)：扩展安装、故障直连回退、原始请求副本、离线存档补录、只读历史同步与确认清理
  - [Pi 当前与历史请求还原](docs/pi-current.md)：「Pi 当前」实时解析接口、边界与运行时补充来源
  - [网页视图、Token 估算与费用计算](docs/web-ui-and-metrics.md)：首页汇总与排序、折线图交互、分块展示、本地分词标定与模型计费规则
  - [上下文模型与缓存影响](docs/context-model.md)：页面展示顺序、后端分词实测系数及前缀缓存失效条件
- **代理、运维与存储**
  - [代理协议、API 与存储安全边界](docs/proxy-and-storage.md)：代理入口协议、HTTP API、写入队列与读取期限、安全及大小限制
  - [CLI 运维、启停生命周期与诊断日志](docs/operations-and-diagnostics.md)：停机排空机制、`backup`/`prune`、持久删除标记与 `loom logs` 用法
  - [会话读取、标题和 Pi 临时存档](docs/session-reliability.md)：独立只读 worker 与并发一致性
  - [首页和会话加载](docs/home-performance.md)：可重建会话汇总索引设计
  - [增量上下文存储（schema 12）](docs/storage-incremental.md) · [SQLite 日志模式（WAL + FULL）](docs/storage-journaling.md) · [schema 12 存储升级与恢复](docs/storage-migration.md)
- **基准与验收记录**
  - [增量存储验收基准（schema 12）](docs/benchmarks/storage-incremental-2026-11-13.md) · [上一版重构基准（schema 10→11）](docs/benchmarks/storage-refactor-2026-11-13.md)

## 许可证

本项目采用 **MIT + NO CLAUDE License (`MITNC-1.0`)**（`LicenseRef-MITNC-1.0`，source-available，基于 MIT 条款但排除 Anthropic, PBC 及其关联方），完整条款见 [LICENSE](LICENSE)。价格表上游数据保留其原始 MIT 许可，见 [src/PI-PRICE-LICENSE.txt](src/PI-PRICE-LICENSE.txt)。
