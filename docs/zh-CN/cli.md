# CLI 安装与配置

[English](../cli.md) | **简体中文**

## 在终端使用 `loom`

需要 Node.js 24+。Pi、DSH 和 OpenCode 用户可以直接在会话内使用 `/loom`。如需在终端备份、清理数据或查看日志，可任选以下方式。

- **直接复用 `pi install` 已装好的 `loom`（推荐：不重复安装，跟随 `pi update` 自动同步版本）**：
  `pi install npm:context-loom` 已经把 `loom` 可执行文件生成在 `~/.pi/agent/npm/node_modules/.bin`（若自定义了 `PI_CODING_AGENT_DIR` 则在该目录下）。将其加入 `PATH`（或单独建一条软链）即可在终端直接使用：

  ```sh
  # macOS / Linux — 写入 ~/.zshrc 或 ~/.bashrc 后执行 source 生效：
  export PATH="$HOME/.pi/agent/npm/node_modules/.bin:$PATH"

  # 或只软链 loom 到 ~/.local/bin（需确保 ~/.local/bin 在 PATH 中）：
  mkdir -p ~/.local/bin
  ln -s "$HOME/.pi/agent/npm/node_modules/.bin/loom" "$HOME/.local/bin/loom"
  ```

  ```powershell
  # Windows (PowerShell) — 永久写入当前用户 Path（重开终端生效）：
  $bin = "$env:USERPROFILE\.pi\agent\npm\node_modules\.bin"
  $p = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($p -notlike "*$bin*") { [Environment]::SetEnvironmentVariable("Path", "$p;$bin", "User") }
  ```

- **不改 `PATH` 临时执行**：

  ```sh
  npx context-loom status
  ```

- **单独全局安装 CLI**：

  ```sh
  npm install -g context-loom
  # 或 pnpm add -g context-loom
  ```

  > 提示：同时使用 `pi install` 与 `npm install -g` 会在本机保存两份副本，后续升级请两边同步更新（`pi update` 与 `npm install -g context-loom@latest`）。
## 从源码安装

需要 **Node.js 24+** 与 **pnpm 11**（确保 pnpm 全局可执行目录在 `PATH` 中）：

```sh
git clone https://github.com/yanhuojiyusheng/context-loom.git
cd context-loom
pnpm install --frozen-lockfile
pnpm build            # 编译服务端/扩展 JS、网页资源与运行时资源到 dist/
pnpm add --global .   # 将 `loom` 命令安装到全局 PATH
loom install pi       # 写入受管 Pi 扩展入口、启动服务并调度历史同步
```

重启已在运行的 Pi，访问 `http://127.0.0.1:18900` 即可查看。卸载受管入口执行 `loom uninstall pi`。

## CLI 常用命令

执行离线数据库命令前，请先运行 `loom stop`。详见[运维与诊断](operations-and-diagnostics.md)。

| 命令                                                    | 说明                                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `loom` / `loom start`                                   | 启动后台服务（已在运行时复用并打印面板地址与 PID）                                                                                                     |
| `loom status`                                           | 查看运行状态、数据目录与磁盘占用（不会启动服务）                                                                                                       |
| `loom stop`                                             | 核对身份后优雅停止服务（排空在途响应与写入队列）                                                                                                       |
| `loom restart`                                          | 优雅重启服务，打印原 PID 与新 PID                                                                                                                      |
| `loom serve`                                            | 前台运行服务，便于调试查看日志（支持 `LOOM_PORT=0`）                                                                                                   |
| `loom wrap [--agent <id>] [--upstream <url>] <cmd>`     | 以环境变量或临时参数注入方式启动代理包裹的 Agent（如 `claude`、`codex`、`opencode`、`gemini`、`hermes`；Codex 自动注入 `-c` 参数），不改写本地配置文件 |
| `loom logs`                                             | 实时追踪启动、保存、直连与补录诊断日志（支持 `--source`、`--since`、`--id`、`--dir`、`--json`、`--raw`）                                               |
| `loom backup <file>`                                    | 停服时执行 `VACUUM INTO` + 完整性校验并原子生成整库备份                                                                                                |
| `loom prune --before <日期> \| --keep <n>`              | 停服时预览或清理（加 `--confirm`）旧已结束记录                                                                                                         |
| `loom storage report \| backups \| migrate \| rollback` | 查看存储占用、备份管理及旧 schema 离线迁移/回退                                                                                                        |
| `loom install pi` / `loom uninstall pi`                 | 安装或卸载受管 Pi 扩展入口（源码安装方式使用）                                                                                                         |

## 环境变量

| 变量                         | 默认值                   | 说明                                                                                  |
| ---------------------------- | ------------------------ | ------------------------------------------------------------------------------------- |
| `LOOM_PORT`                  | `18900`                  | 本地回环监听端口（`loom serve` 支持 `0` 自动分配）                                    |
| `LOOM_URL`                   | `http://127.0.0.1:18900` | 优先于 `LOOM_PORT`，仅允许无路径/凭据的 `http://127.0.0.1:<端口>`                     |
| `LOOM_DATA_DIR`              | `~/.context-loom`        | SQLite 数据库、诊断日志与离线临时存档目录                                             |
| `PI_CODING_AGENT_DIR`        | `~/.pi/agent`            | Pi 配置目录（决定扩展安装位置与默认历史同步目录）                                     |
| `LOOM_PI_SESSION_DIRS`       | —                        | 额外 Pi 会话同步根目录，按平台分隔符分隔（Linux/macOS `:`，Win `;`）                  |
| `DSH_HOME`                   | `~/.dsh`                 | DSH 主目录（决定 profile 检测与默认 DSH 历史同步目录）                                |
| `LOOM_DSH_SESSION_DIRS`      | —                        | 额外 DSH 会话同步根目录，按平台分隔符分隔（Linux/macOS `:`，Win `;`）                 |
| `HERMES_HOME`                | `~/.hermes`              | Hermes 主目录（Windows 默认 `%LOCALAPPDATA%/hermes`；决定插件检测与默认 SQLite 同步） |
| `LOOM_HERMES_SESSION_DIRS`   | —                        | 额外 Hermes Profile 同步根目录，按平台分隔符分隔（Linux/macOS `:`，Win `;`）          |
| `OPENCODE_CONFIG_DIR`        | `~/.config/opencode`     | OpenCode 配置目录（优先于 `$XDG_CONFIG_HOME/opencode`；决定插件检测位置）             |
| `OPENCODE_DB`                | `opencode.db`            | `$XDG_DATA_HOME/opencode` 下的 OpenCode SQLite 数据库文件名或路径                     |
| `LOOM_OPENCODE_SESSION_DIRS` | —                        | 额外 OpenCode 数据同步根目录，按平台分隔符分隔（Linux/macOS `:`，Win `;`）            |
| `CODEX_HOME`                 | `~/.codex`               | Codex CLI 主目录（决定配置/钩子检测与默认 rollout/SQLite 历史同步目录）               |
| `LOOM_CODEX_SESSION_DIRS`    | —                        | 额外 Codex CLI 同步根目录，按平台分隔符分隔（Linux/macOS `:`，Win `;`）               |
| `LOOM_PI_MAX_FILE_BYTES`     | `2147483648`（2 GiB）    | 单个 Pi JSONL 会话文件同步体积上限（字节）                                            |
| `LOOM_PI_TEMP_DIR`           | 系统临时目录             | 自定义临时工作目录前缀（用于识别临时目录来源）                                        |
| `LOOM_QUEUE_MAX_BYTES`       | `268435456`（256 MiB）   | 内存写入队列字节上限（非负整数，重启生效）                                            |
| `LOOM_QUEUE_MAX_ITEMS`       | `1024`                   | 内存写入队列条数上限（非负整数，重启生效）                                            |
