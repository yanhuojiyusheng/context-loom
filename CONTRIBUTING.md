# Contributing to Context Loom

Thanks for your interest in improving Context Loom. This guide covers the development environment, verification commands, commit conventions, and documentation i18n requirements.

## Development Environment

- **Node.js 24+** and **pnpm 11** (with pnpm's global bin directory in `PATH`)
- TypeScript everywhere: server, web UI, Pi extension, and tests. No web or backend frameworks; only two runtime dependencies (`gpt-tokenizer` and `image-size`).

```sh
git clone https://github.com/yanhuojiyusheng/context-loom.git
cd context-loom
pnpm install --frozen-lockfile
pnpm build            # Compile server/extension JS, browser assets and runtime resources into dist/
```

Run `pnpm build` after editing any file under `src/`, `extensions/`, or `web/`. Source checkouts run the TypeScript CLI directly; npm packages ship compiled JavaScript under `dist/`. For a local run against Pi, see "Option 3: Install from Source" in the [README](README.md) (or the [Chinese README](README.zh-CN.md)).

## Verification Commands

Run checks proportional to your change; the standard set before submitting is:

```sh
pnpm typecheck     # Type-check server + browser TypeScript
pnpm lint          # Biome lint and formatting check
pnpm docs:check    # Check document pairs, links, and language switches
pnpm version:check # package.json version matches README status markers
pnpm build         # Compile server/extension JS, web assets and runtime resources
pnpm test          # Full test suite (pass `-v` for verbose output)
pnpm test:pi       # End-to-end check against real Pi CLI (optional; needs network or PI_CLI)
```

- Regular tests run against local mock upstreams and require no real models or API keys.
- Never report checks as passing if they were not run.
- If you change user-visible behavior, update tests, docs, and `CHANGELOG.md` together.

## Commit Conventions

- **Granularity**: one independently verifiable and revertible feature or fix per commit; include related implementation, tests, and docs. Keep unrelated changes separate; split large features into working increments.
- **Scope**: check the working tree and staged diff, stage by explicit path, and never include secrets, local configuration, runtime logs, or datasets.
- **Message format**: `type(scope): concrete change`, scope optional, e.g. `feat(proxy): persist model requests and responses`. Common types: `feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`. Keep the body for rationale and verification results only when needed; no AI signatures.
- **Changelog**: add user-visible changes under `## [Unreleased]` in `CHANGELOG.md`, in English, using the `### New Features` / `### Added` / `### Changed` / `### Fixed` sections (omit empty ones).
- **Push**: commits are reviewed before pushing; do not amend, rebase, reset, or force push without explicit authorization.

## Documentation i18n

Documentation is English-first with a complete Simplified Chinese mirror:

- English primary docs: `README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `docs/**/*.md`
- Chinese mirror: `README.zh-CN.md`, `docs/zh-CN/**/*.md` (same relative paths, including `docs/zh-CN/benchmarks/`)

Requirements when editing docs:

1. **Update both languages in the same commit**; keep heading counts, numbers, formulas, SQL/HTTP identifiers, and cross-links in sync.
2. **Keep the language switch bar** directly under each H1, linking the English and Simplified Chinese versions (active language bold, the other a link), using the correct relative path: `docs/`, `docs/zh-CN/`, `docs/benchmarks/`, `docs/zh-CN/benchmarks/`, or repository root. See `README.md` / `README.zh-CN.md` and `docs/zh-CN/AGENTS.md` for the exact format.
3. **Keep English docs Chinese-free** — preserve Chinese only in explicit examples where the Chinese text itself is the subject, quoted as a literal.
4. **Do not duplicate** shared assets (`docs/assets/`) or benchmark `.json` data; Chinese benchmark docs link to `../../benchmarks/*.json`.
5. Run `pnpm docs:check` before submitting.
