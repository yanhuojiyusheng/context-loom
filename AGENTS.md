# Context Loom

**English** | [简体中文](docs/zh-CN/AGENTS.md)

## Project Direction

- A context management tool for AI agents; currently supports Pi, DeepSeek Harness (DSH), Hermes Agent, OpenCode, Codex CLI, OpenClaw, and Google Antigravity, with other agents left for later.
- Model requests from Pi, DSH, Hermes, OpenCode, Codex CLI, OpenClaw, and Antigravity are captured through a local HTTP proxy, native agent SDK plugin, or read-only transcript sync + lifecycle hooks and inspected in a web UI. Pi attaches via its extension, DSH attaches via its Cordis bundle, Hermes attaches via its `hermes_sdk` Python plugin, OpenCode attaches via its V2 server plugin (`context-loom/server`), Codex CLI attaches via managed `config.toml` + `SessionStart` hook or `loom wrap codex`, OpenClaw attaches via its native ESM plugin (`openclaw.plugin.json` / `before_model_request` + `llm_input`/`llm_output`), and Antigravity attaches via its native lifecycle-hook plugin (`extensions/antigravity/`) + read-only `transcript_full.jsonl` sync across CLI, App, and IDE; currently supports OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Interactions.
- TypeScript is the primary language: server, web interaction, extension, and tests are all written in TS; HTML/CSS handles structure and styling, and browser JavaScript is a compiled artifact.
- The current goal is recording and inspection; context editing and compression strategies come later, without building a generic framework ahead of time.

## Established Behavior

- The first version provides both a continuous conversation view and a per-request/response view, covering user input, model output, and tool information carried in requests.
- Preserve Pi's streaming output; the web UI may update after each response finishes.
- Records are persisted locally, viewable across restarts, and support manual deletion; authentication secrets are never stored.
- Recording failures never block forwarding; missing records are explicitly surfaced, and partial history is never shown as complete.
- Future editing and compression must keep both the original and modified versions with diff support; the original is what the proxy received, the modified is what was actually forwarded.
- Modifications only take effect on the proxy side and never write back to Pi's local session. Edits are saved as drafts first and take effect from the next model request after applying; already-sent requests are untouched.
- Each request is linked to the exact version actually used and its response; compression effectiveness must be verified, never assumed lossless for information or answer quality.

## Collaboration

- Development is mainly driven by AI agents: the user decides goals and trade-offs, and agents implement, verify, and explain results. Clear development tasks proceed directly without asking for edit permission each time.
- Communicate in Chinese; for important design decisions, present the approach and costs first — ordinary implementation details are left to the agent.
- Prefer simple implementations and existing capabilities with few dependencies; advance in verifiable small steps, avoid unrelated refactors, and never move user files without permission.
- Read the relevant code before editing and run verification proportional to the change afterward; report what changed, verification results, and unresolved issues, and never claim checks ran that did not.

## Git and Commit Rules

- **Commit granularity**: one independently verifiable and revertible feature or fix per commit, with related implementation, tests, and docs committed together. Keep unrelated changes separate; split large features into working increments rather than mechanically by file or development round.
- **When to commit**: commit directly after implementation is complete and relevant checks pass, batching cleanly per verifiable feature or fix.
- **Commit scope**: check working-tree and staged diffs before committing, stage by explicit path, and include only changes for the current task; never include the user's existing modifications, secrets, local configuration, runtime logs, or datasets.
- **Commit messages**: use `type(scope): concrete change`, with scope optional, e.g. `feat(proxy): persist model requests and responses`. Common types are feat, fix, refactor, test, docs, build, ci, chore; add rationale and verification results in the body only when necessary, and never add AI signatures.
- **Remote push**: the user must first review the commits to push, change summary, and verification results. The user pushes by default; only push when the user explicitly approves and asks the agent to. Permission to commit does not imply permission to push, and review approval does not automatically authorize pushing on the user's behalf.
- **History protection**: without explicit authorization, never amend, rebase, reset, force push, or discard user changes.

## Changelog Rules (CHANGELOG.md)

- **Format aligned with Pi**: `CHANGELOG.md` is automatically shown in the Pi client under "Extension Updates" after upgrading, and is automatically extracted into GitHub Release notes by `.github/workflows/release.yml`. Keep `## [Unreleased]` at the top; released versions use `## [x.y.z] - YYYY-MM-DD` (version matches `package.json`).
- **Sections**: written in English and user-facing, including as needed the four sections below (omit empty ones):
  - `### New Features`: key new features, formatted as `- **Bold title**: concise description`;
  - `### Added`: details of new commands, options, APIs, or capabilities;
  - `### Changed`: adjustments to existing behavior, UI, or workflows;
  - `### Fixed`: bug fixes and stability improvements.
- **When to update**: when completing a user-visible feature, fix, or behavior change, add entries under `## [Unreleased]` (pure internal refactors or test tweaks may be omitted); when releasing via `npm version patch/minor/major`, `scripts/sync-version.ts --changelog` automatically promotes non-empty `## [Unreleased]` entries to `## [x.y.z] - YYYY-MM-DD` and keeps a fresh `## [Unreleased]` heading at the top.

## Documentation i18n Rules

- **English-first primary docs**: `README.md`, `AGENTS.md`, `CONTRIBUTING.md`, and `docs/**/*.md` are the English primary documents; `README.zh-CN.md` and `docs/zh-CN/**/*.md` keep the complete Simplified Chinese versions.
- **1:1 pairing**: every English doc under `docs/` has a matching file under `docs/zh-CN/` at the same relative path (including `docs/benchmarks/` → `docs/zh-CN/benchmarks/`). Shared assets and benchmark `.json` data are single-source and not duplicated.
- **Language switch bar**: every doc places a switch bar directly under its H1 that links to the English and Simplified Chinese versions (the active language is bold, the other is a link), using the correct relative path for `docs/` and `docs/benchmarks/` files — see `README.md` / `README.zh-CN.md` and `docs/zh-CN/AGENTS.md` for the exact format.
- **Update both sides together**: when changing documentation content, update the paired English and Chinese files in the same commit; keep headings, section counts, numbers, formulas, SQL/HTTP identifiers, and cross-links consistent between the two versions.
- **Verify**: run `pnpm docs:check` to verify file pairing, relative links, language switch bars, Chinese-free English docs, and heading-count parity.
