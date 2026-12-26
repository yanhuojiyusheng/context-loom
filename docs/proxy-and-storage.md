# Proxy protocol, API, and storage security boundaries

**English** | [简体中文](zh-CN/proxy-and-storage.md)

This document describes the local HTTP proxy protocol conventions, public HTTP API, SQLite storage and write-queue behavior, and security and capacity limits.

Related docs: [Incremental context storage (schema 12)](storage-incremental.md) · [Schema 12 migration and recovery](storage-migration.md) · [SQLite journal mode (WAL + FULL)](storage-journaling.md)

## Proxy entry and protocol support

- **Entry format**: `/proxy/<encodeURIComponent(upstream base URL)>` or agent-tagged `/proxy/@<agentId>/<encodeURIComponent(upstream base URL)>`, appended with `/chat/completions`, `/responses`, `/messages`, or `/interactions` according to the protocol.
  - The upstream base URL includes its original path prefix such as `/v1`, without the endpoint suffix; URLs with credentials, query parameters, or fragments inside the encoded base are rejected. Request-level query strings (such as `?beta=true`) are forwarded upstream without being persisted in SQLite.
  - Tagged `/proxy/@<agentId>/...` routes attribute recorded inference requests to `<agentId>` when no `x-loom-client` header is sent (used by `loom wrap`), and transparently pass through non-inference endpoints (such as `GET /v1/models` or `POST /v1/messages/count_tokens`) without recording them in SQLite.
- **Supported protocols**: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Interactions, with JSON/SSE streaming and non-streaming responses; WebSocket and compressed response encodings are not supported.
  - The proxy tells upstream it does not accept compressed encodings; if upstream still returns compressed content, the bytes are forwarded as-is, but the local record is marked incomplete and notes the unsupported encoding.
  - Captured responses are decoded incrementally as UTF-8; SSE parsing supports CRLF, LF, a single CR, and mixed line endings, while forwarding and archiving preserve upstream raw bytes.
  - Responses and Anthropic requests are converted for display only when viewing and tokenizing; storage and forwarding keep the native request. Anthropic input usage is counted as `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`, and cache hits use the read usage.
- **Custom correlation headers** (never forwarded upstream):
  - `x-loom-session`: associates the session; requests without a session identifier are recorded independently by default.
  - `x-loom-branch`: records the Pi branch position.
  - `x-loom-session-name`: syncs the session name; `x-loom-request-id`: correlates the same Pi call.
  - A `pi-goal` goal-audit request without `x-loom-session` is assigned to the `audit:<goalId>` session based on the `Goal id:` in the prompt, and a `branch_id` is written from the prompt fingerprint (skipping compression prompts, compression results, and ACP reference markers) to distinguish audit turns.

## HTTP API overview

- `GET /api/status`: returns service status, capability list, and `storage` write-queue counters (pending writes, retrying, abandoned on timeout, permanent failures, rejected because the queue is full) plus recent WAL maintenance samples.
- `GET /api/requests` / `GET /api/requests/:id` / `DELETE /api/requests/:id`: list, view, and manually delete requests (deleting one request does not clear shared text reused by other request snapshots).
- `GET /api/requests/diff?before=<UUID>&after=<UUID>&version=original|forwarded`: compares messages, tool references, and parameters between two requests in the same session without decompressing bodies.
- `POST /api/pi/payload` / `GET /api/pi/payload/:key`: receives (limit 32 MiB) and reads Pi original request copies; `key` accepts only a 16-character hexadecimal content hash.
- `GET /api/sync` / `POST /api/sync`: queries unified sync status across Pi and registered local history adapters (such as DSH) and triggers full or per-agent scans (`{"agent":"all"|"pi"|"dsh"|...}`).
- `GET /api/pi/sync` / `POST /api/pi/sync`: queries sync status and triggers a full sync or retries by failure source.
- `GET /api/context-presets`, `GET|PUT /api/sessions/:id/context-edit`, and `POST /api/sessions/:id/context-edit/apply`: lists built-in/custom presets and manages context edit plans. Built-in presets are currently API-only (no web UI toggles); `PUT` accepts `{"ops":[],"presetIds":["builtin-slim-old-tools"],"apply":true}` (`apply` is optional; without it the plan stays a draft until the `/apply` call).

## Storage, queue, and read budgets

- **SQLite storage (schema 12)**:
  - Data is stored in `loom.sqlite` in the record directory, using bounded-depth differential snapshots and body chunk reuse; the main database and `-wal`/`-shm` are readable and writable only by the current user.
  - Uses `WAL + FULL` mode; automatic checkpoint every 1000 pages, the worker attempts WAL reclamation every 30 seconds when idle, and a bounded reclamation runs on close.
  - Old schemas 0–11 require an explicit offline upgrade: `loom storage report` / `loom storage backups` can be viewed online, while `loom storage migrate` previews and, with the service stopped and `--confirm`, performs full verification and a reversible upgrade (see [migration guide](storage-migration.md)).
- **Asynchronous write queue**:
  - Request start and end are queued for writing separately; forwarding to upstream does not wait for storage. Response parsing and detail tokenization run in a background worker.
  - Defaults are **256 MiB** (`LOOM_QUEUE_MAX_BYTES`) and **1024 items** (`LOOM_QUEUE_MAX_ITEMS`), both non-negative decimal safe integers (0 rejects all writes, effective before startup).
  - Retries only on SQLite `BUSY/LOCKED`, with a default total budget of 30 seconds from enqueue; on timeout, permanent failure, or a full queue, forwarding continues and warnings are reported by category on the page and in `/api/status` (writes not yet persisted are never marked as saved). The queue lives in memory, so a hard kill, power loss, or shutdown timeout may lose content not yet persisted.
- **Web API read budgets**:
  - By default a shared 10-second read deadline applies; timeout returns a retryable `503`; large responses use recursive chunked JSON encoding, yielding to the event loop and checking the deadline after each chunk.
  - Pi history and read-only queries run in a dedicated read-only worker; on timeout the blocked worker is reclaimed and undispatched backfills are cancelled; homepage index rebuilds use a separate connection and are terminated directly on timeout, without blocking the write queue.

## Security and capacity boundaries

- **Local trust and authentication isolation**:
  - Listens only on loopback `127.0.0.1`; Host and Origin checks restrict browser cross-origin access; multi-user hosts must isolate the port at the system level.
  - Authentication headers are used only for forwarding and are **never persisted**; message bodies and raw responses are persisted, so sensitive information in bodies is stored as well.
- **Size and timeout limits**:
  - A single request is limited to **32 MiB**; exceeding it returns `413` (and does not consume the pending Pi original copy).
  - The request body must be read within **120 seconds**, otherwise `408` is returned without forwarding; the upstream idle timeout is **5 minutes**.
  - Responses are always forwarded in full, but locally only the first **32 MiB** is captured (marked incomplete when exceeded); invalid upstream response headers return `502` and mark the record incomplete.
- **Same-origin response header isolation**:
  - Proxy responses share the web UI's origin; only body-related headers are passed through (media type, encoding, length, language, `Retry-After`, download filename), with `nosniff`, `no-store`, and a sandbox CSP always added; `Set-Cookie`, `Location`, `Refresh`, CORS, and custom headers are not passed through; non-model media (such as `text/html`) is relabeled `text/plain`.
- **Boundaries not yet implemented**: compression policies and other agent integrations remain for later; records already keep `request` and `forwardedRequest` separately, covering model request content but not capturing Pi local UI actions.
