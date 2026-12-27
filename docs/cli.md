# CLI installation and configuration

**English** | [简体中文](zh-CN/cli.md)

## Run `loom` in a terminal

Use Node.js 24 or later. Pi, DSH, and OpenCode users can run `/loom` inside a session. For backups, cleanup, or logs in a terminal, choose one of the following options.

- **Reuse the copy already installed by `pi install` (Recommended — no duplicate install, stays in sync with `pi update`)**:
  `pi install npm:context-loom` already places the `loom` binary under `~/.pi/agent/npm/node_modules/.bin` (or `$PI_CODING_AGENT_DIR/npm/node_modules/.bin`). Add it to your `PATH` (or symlink just `loom`):

  ```sh
  # macOS / Linux — add to ~/.zshrc or ~/.bashrc:
  export PATH="$HOME/.pi/agent/npm/node_modules/.bin:$PATH"

  # Or symlink only `loom` into ~/.local/bin (ensure ~/.local/bin is in PATH):
  mkdir -p ~/.local/bin
  ln -s "$HOME/.pi/agent/npm/node_modules/.bin/loom" "$HOME/.local/bin/loom"
  ```

  ```powershell
  # Windows (PowerShell) — add to user Path (reopen terminal to take effect):
  $bin = "$env:USERPROFILE\.pi\agent\npm\node_modules\.bin"
  $p = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($p -notlike "*$bin*") { [Environment]::SetEnvironmentVariable("Path", "$p;$bin", "User") }
  ```

- **One-off without changing `PATH`**:

  ```sh
  npx context-loom status
  ```

- **Standalone global install**:

  ```sh
  npm install -g context-loom
  # or: pnpm add -g context-loom
  ```

  > Note: Installing globally alongside `pi install` keeps two separate copies on disk; update both (`pi update` and `npm install -g context-loom@latest`) to keep versions aligned.
## Install from source

Requires **Node.js 24+** and **pnpm 11** (with pnpm's global bin directory in `PATH`):

```sh
git clone https://github.com/yanhuojiyusheng/context-loom.git
cd context-loom
pnpm install --frozen-lockfile
pnpm build            # Compile server/extension JS, browser assets and runtime resources into dist/
pnpm add --global .   # Expose the `loom` CLI in PATH
loom install pi       # Register managed Pi extension, start service, schedule history sync
```

Restart any running Pi session and open `http://127.0.0.1:18900`. To remove the managed extension entry, run `loom uninstall pi`.

## CLI Commands

Run `loom stop` before offline database commands. See [operations and diagnostics](operations-and-diagnostics.md) for details.

| Command                                                 | Description                                                                                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `loom` / `loom start`                                   | Start the background service (or reuse an existing one) and print the panel URL                                                                                          |
| `loom status`                                           | Show running service status, data directory, and disk usage (never starts the service)                                                                                   |
| `loom stop`                                             | Verify service identity and gracefully drain in-flight responses and writes before stopping                                                                              |
| `loom restart`                                          | Gracefully stop and restart the service                                                                                                                                  |
| `loom serve`                                            | Run the service in the foreground (supports `LOOM_PORT=0`)                                                                                                               |
| `loom wrap [--agent <id>] [--upstream <url>] <cmd>`     | Launch an agent (`claude`, `codex`, `opencode`, `gemini`, `hermes`) with proxy routing injected (`-c` flags for Codex, env vars for others) without editing config files |
| `loom logs`                                             | Stream startup, write, failover, and replay diagnostics (`--source`, `--since`, `--id`, `--dir`, `--json`, `--raw`)                                                      |
| `loom backup <file>`                                    | Offline `VACUUM INTO` snapshot with integrity verification and atomic publish                                                                                            |
| `loom prune --before <date> \| --keep <n>`              | Offline preview or deletion (`--confirm`) of older finished records                                                                                                      |
| `loom storage report \| backups \| migrate \| rollback` | Inspect storage footprint, manage backups, and run offline schema migrations/rollbacks                                                                                   |
| `loom install pi` / `loom uninstall pi`                 | Install or remove the managed Pi extension entry (source installs)                                                                                                       |

## Environment Variables

| Variable                     | Default                  | Description                                                                                    |
| ---------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------- |
| `LOOM_PORT`                  | `18900`                  | Loopback listen port (`loom serve` also accepts `0`)                                           |
| `LOOM_URL`                   | `http://127.0.0.1:18900` | Overrides `LOOM_PORT`; must be `http://127.0.0.1:<port>` with no path/credentials              |
| `LOOM_DATA_DIR`              | `~/.context-loom`        | Directory for SQLite database, diagnostic logs, and offline archives                           |
| `PI_CODING_AGENT_DIR`        | `~/.pi/agent`            | Pi config directory (controls extension install target and default session sync)               |
| `LOOM_PI_SESSION_DIRS`       | —                        | Additional Pi session sync roots separated by platform delimiter (`:` or `;`)                  |
| `DSH_HOME`                   | `~/.dsh`                 | DSH home directory (controls profile detection and default DSH session sync)                   |
| `LOOM_DSH_SESSION_DIRS`      | —                        | Additional DSH session sync roots separated by platform delimiter (`:` or `;`)                 |
| `HERMES_HOME`                | `~/.hermes`              | Hermes home directory (Windows default `%LOCALAPPDATA%/hermes`; controls plugin & SQLite sync) |
| `LOOM_HERMES_SESSION_DIRS`   | —                        | Additional Hermes profile sync roots separated by platform delimiter (`:` or `;`)              |
| `OPENCODE_CONFIG_DIR`        | `~/.config/opencode`     | OpenCode config directory (overrides `$XDG_CONFIG_HOME/opencode`; controls plugin detection)   |
| `OPENCODE_DB`                | `opencode.db`            | OpenCode SQLite database filename or path under `$XDG_DATA_HOME/opencode`                      |
| `LOOM_OPENCODE_SESSION_DIRS` | —                        | Additional OpenCode data sync roots separated by platform delimiter (`:` or `;`)               |
| `CODEX_HOME`                 | `~/.codex`               | Codex CLI home directory (controls config/hook detection and default rollout/SQLite sync)      |
| `LOOM_CODEX_SESSION_DIRS`    | —                        | Additional Codex CLI sync roots separated by platform delimiter (`:` or `;`)                   |
| `LOOM_PI_MAX_FILE_BYTES`     | `2147483648` (2 GiB)     | Maximum single Pi JSONL file size synced (bytes)                                               |
| `LOOM_PI_TEMP_DIR`           | OS temp dir              | Custom temporary workspace path prefix                                                         |
| `LOOM_QUEUE_MAX_BYTES`       | `268435456` (256 MiB)    | In-memory write queue byte limit (non-negative integer, applies on restart)                    |
| `LOOM_QUEUE_MAX_ITEMS`       | `1024`                   | In-memory write queue item limit (non-negative integer, applies on restart)                    |
