# Changelog

## [0.1.0] - 2026-12-21

- Local HTTP proxy for Pi supporting OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Interactions with streaming preserved.
- Automatic Pi extension integration with service auto-start, direct-upstream failover, offline request archiving, and replay.
- Read-only Pi session history sync, live "Pi Current" context view, per-turn diff view, cache hit-rate charts, token distribution treemap, and cost analytics.
- Proxy-side context editing mode with draft/apply lifecycle, preview and prompt-cache impact estimation, and original-vs-forwarded comparison without modifying Pi local session files.
- Persistent SQLite storage (WAL + FULL) with incremental snapshots, backup/prune CLI commands, and diagnostic log streaming.
