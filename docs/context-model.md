# Context Model: Request Content and Display

**English** | [简体中文](zh-CN/context-model.md)

This document explains how the page displays request content and what cache impact to consider when editing context in the future. The proxy can record the request actually forwarded, but cannot observe the template that the upstream server ultimately renders to the model.

## 1. How request content is displayed

In an OpenAI Chat Completions request body, `tools` and `messages` are two peer fields. For readability, the page organizes them in this order:

```
[tool definitions]  →  [system / developer instructions]  →  [messages rendered in order]
```

- This is the page display order; different upstreams may use different model input templates, so neither the request nor the page order alone determines the actual assembly order.
- The page displays request parameters such as `model`, `stream`, `stream_options`, `store`, `max_completion_tokens`, `reasoning_effort`, and `prompt_cache_key` separately from content blocks; some parameters may still affect upstream processing.
- Only the leading consecutive `system` and `developer` messages are taken as "instructions"; messages appearing after the conversation stay in place.

Within a single message, content is also displayed in the page's organizing order rather than field occurrence order:

```
assistant: thinking (reasoning_content / reasoning_details) → body (content) → tool calls (tool_calls)
```

JSON object member order does not represent model input order; on some upstreams pi returns thinking as a `reasoning_details` array that enters subsequent requests. The page can display recorded fields, but cannot determine the upstream token order or wrapping from them.

The proxy records the request it receives, but before reaching the proxy the request may already have been rewritten by other extensions in the pi process. One known case: ACP (bili) rebuilds the OpenAI request body at the fetch layer, recognizes only `reasoning_content`, drops historical thinking that pi returns as `reasoning` as an unknown field, and may trim earlier messages. So "thinking present/absent in the request" does not equal "present/absent on the pi side": the page uses the original request captured by the extension before that provider call enters fetch (preferred when available) or the synced pi session history, matches by the id in `tool_calls`, and backfills the missing thinking as a normal thinking block on the corresponding message without extra annotation. Comparison data affects display only; the proxy still forwards the request it received byte-for-byte.

## 2. In-memory model (basis for editing)

The page currently displays content by request JSON path. Future editing needs writable units, with example sources as follows:

| unit                                | Source JSON path (example)                                                                  | Page display               |
| ----------------------------------- | ------------------------------------------------------------------------------------------- | -------------------------- |
| Tool definition                     | `tools[i].function.name` / `.description` / `.parameters`                                   | a function schema          |
| Instruction body                    | the part of `messages[0].content` not split by markers                                      | system text                |
| Skills / MCP / project instructions | marked sections such as `<skills>`, `<mcp …>`, `<project_context>` in `messages[0].content` | corresponding section text |
| User input                          | `messages[3].content` (string or `[{type:'text'}]`)                                         | user message               |
| Model body                          | `messages[2].content`                                                                       | assistant message          |
| Model thinking                      | `messages[2].reasoning_details` / `reasoning_content`                                       | assistant reasoning block  |
| Tool call                           | `messages[2].tool_calls[j]`                                                                 | call name + arguments      |
| Tool result                         | `messages[4].content` (role=`tool`)                                                         | tool output                |

Each unit must carry:

- **stable id** (positional index + category, e.g. `t1`, `m0`, `m0.p0`), used for edit drafts and before/after comparison;
- **original text**: the record stores the full content of the actually forwarded request, including structured segments and extra fields; double-clicking a text block shows only the corresponding text, while other structured blocks show the corresponding object. The full request can be viewed in the request/response view. Records store parsed JSON and cannot guarantee the original network byte format;
- **display text**: the content used for reading on the page; the actual upstream rendering form is unknown;
- **order key**: its position in the request and on the page; cache impact cannot simply assume the page order is the upstream template order;
- **token estimate**: `requestTokens()` in `src/tokens.ts` already produces the `units` table by these ids, keyed by the JSON paths in the table above — `tools` (whole-block total), `tools[3]` (single tool), `messages[2].content`, `messages[2].content[1]` (segment), `messages[0].content.sections[2]` (instruction section), `messages[6].tool_calls[0]`, `messages[1].reasoning_content`. The page reads the same keys to show each block's estimate; for proxy requests with a measured input token count it also shows the estimated share. While a request is in progress and no usage is available yet, the share is computed from the sum of block estimates, then replaced with the measured input once the response finishes. Backfilled thinking (present on the pi side, absent in the request) is not in `units`; it is provided separately by `backfilled` (message index → local count), and the page applies the same factor to show its tokens; it is not included in `estimated`, because it was not part of the request. The pi history projection does not correspond to a single request and shows no share.

Editing is not implemented yet. When it is, source paths and original values must be preserved, and page order must be explicitly distinguished from upstream template order. pi history comes from session records and is not guaranteed to match any actually sent request.

## 3. Editing semantics (future implementation)

- Edits change only the **proxy-side forwarded request**; they are never written back to the pi local session, and pi history stays as-is.
- Drafts are stored outside records; clicking "Apply" takes effect from the **next** model request, and already-sent requests are unaffected.
- The original request (`request`) and modified request (`forwardedRequest`) are persisted separately, and both can be viewed and compared; once the proxy no longer "forwards only raw bytes", this distinction is the sole basis for judging cache and quality.
- A unit's source path determines where to edit: changing instruction body edits `messages[0].content`, changing a tool description edits `tools[i].function.description`, deleting a history entry edits a `messages` array element. Deletions/insertions shift subsequent unit positions, so drafts are stored with a dual key of id + original position and revalidated on apply.

## 4. How cache impact is calculated and displayed

Caching is an exact match on the **rendered token prefix** (Anthropic: prefix cache; OpenAI: automatic prefix cache, on by default). Therefore:

- If the upstream rendering order is known, editing a position affects the cached prefix at that position and after; with an unknown template, the exact invalidation range cannot be determined from page position.
- Typical operations that change the prefix: switching models (cache domain changes), adding/removing/reordering tools, changing tool schemas, changing instruction text, rewriting or trimming history, changing any parameter that gets rendered into the prompt.
- The order of top-level request body fields does not affect caching; array order (tools, messages) does.

Computable:

- each unit's **estimated tokens** (local tokenizer count × that backend's calibration factor: messages × `messages`, tool definitions × `tools`) and its share of the measured `prompt_tokens`;
- the previous request's `usage` (`prompt_tokens`, cached hit tokens and their fallback fields) as a real baseline;
- **baseline estimate** = the measured `prompt_tokens` of a tiny request containing only a single "hi", minus that "hi" itself (gpt-6.1-terra 4,094, deepseek-flash 30, glm 12; see §7). This is an empirical baseline, listed separately on the page and not spread across any unit; the source, position, and cache role of the difference are not yet determined;
- with a known specific upstream template, one can try to estimate the prefix before an edit; without a template, the actually reusable cache position cannot be determined;
- "residual" = measured `prompt_tokens` − sum of block estimates − baseline estimate, which should be close to 0 for a correctly calibrated backend; a large value means the backend is uncalibrated or the methodology changed.

Not computable, and therefore not displayed:

- exact token boundaries and per-block token attribution. Chat Completions reports only total cache hits, not hit positions; the local tokenizer is only an approximation (the same content differs up to 1.5× across backends, and increments on short requests are even unreliable).
- measured numbers for "how many tokens this edit saves/costs". Only an estimated prefix and invalidation range can be given, marked with `≈` on the page; the real value waits for the next request's `usage`.

Display approach (current and future):

1. The current page shows estimated tokens for content blocks that have estimates; for proxy requests with a measured input it shows the share, while the pi history projection shows no share. In the future, an estimated prefix can be computed when the upstream template is known;
2. When editing a unit, cache impact beyond it can be estimated only if the corresponding upstream template is known; otherwise the range should be stated as unknown;
3. After applying, show side by side on the new record: the previous prompt-cache hit tokens, the current `usage`, and the positions of the modified units, so users can compare for themselves, rather than having the tool conclude "cache is broken" (the user has rejected automatic risk judgments).

## 5. Explicit non-goals

- Do not guess content sources by keyword (system text appended by plugins without markers always counts as instruction body).
- Do not render transport parameters that do not enter the prompt as content blocks.
- Do not display context in request body field order.
- Do not compare with the previous request to issue cache-risk conclusions; provide only facts and the invalidation range.
- Do not report token counts when there is no data (characters ≠ tokens).

## 6. Open questions (to settle before implementing editing)

1. **Granularity**: is a tool definition one unit for the whole schema, or split into description / each parameter? Finer splitting makes editing and cache impact more precise but fragments the UI more. (Current counting already uses one item per tool, i.e., `tools[i]`; splitting further down to parameters belongs to the editing phase.)
2. ~~**token estimation**~~ (settled): introduce `gpt-tokenizer` (pure JS, o200k vocabulary, offline); block values are converted by the actual backend's calibration factors from the response; the baseline estimate and residual are listed separately; four common backends have been calibrated by probes (§7), and uncalibrated backends are estimated at 1:1 and labeled on the page.
3. **Edit scope**: whether tool schemas (which change the model's available capabilities) and `reasoning_details` (ignored by some upstreams) may be modified.
4. **Persistence**: should drafts live as standalone files under the records directory, or in a database-style index.

## 7. Probe measurements: baseline estimate and backend calibration

Method: send non-streaming requests (`max_completion_tokens: 8`) directly to the local gateway `http://127.0.0.1:3425/v1/chat/completions` and read only `usage.prompt_tokens` (magpie runs on the Windows side, and WSL can reach `127.0.0.1` directly through mirrored networking; credentials are taken from `providers.magpie.apiKey` in `~/.pi/agent/models.json`, never written to disk or printed).

| Variant         | Content                                                                            | What it measures                                     |
| --------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Baseline        | one `{"role":"user","content":"hi"}`                                               | baseline estimate + 1                                |
| Add message     | add assistant `ok` and user `hi`                                                   | template overhead per message                        |
| Add system      | add one system `x`                                                                 | template overhead of system                          |
| Add empty tool  | add an empty function with only `name`/`parameters`                                | tool definition overhead (and check `cached_tokens`) |
| English scaling | repeat the same English text ×23/×93/×372 (3,243/13,113/52,452 characters)         | slope = tokenization methodology                     |
| Chinese scaling | 45-character Chinese unit ×10/×40                                                  | whether Chinese and English methodologies agree      |
| Real payload    | record `07c493fa` (12 tools, 2 messages), sent as `messages` only vs. with `tools` | calibration for tools and messages separately        |

Results (`usage.prompt_tokens`):

| Backend                              | Baseline "hi" | Baseline estimate | English 3 levels                           | Chinese ×10/×40 | Message factor | Tool factor |
| ------------------------------------ | ------------- | ----------------- | ------------------------------------------ | --------------- | -------------- | ----------- |
| gpt-6.1-terra                        | 4,095         | 4,094             | 4,670 / 6,420 / 13,395                     | 4,394 / 5,294   | 1.00           | 0.85        |
| deepseek-flash                       | 31            | 30                | 606 / 2,356 / 9,331                        | 270 / 990       | 1.038          | 1.18        |
| deepseek/deepseek-v4.1-flash-1017-cm | 31            | 30                | identical token-by-token to deepseek-flash | same            | 1.038          | 1.18        |
| z-ai/glm-5.3-flash                   | 13            | 12                | 588 / 2,338 / 9,313                        | 252 / 972       | 1.00           | 1.11        |

`countTokens` on the same English text gives 576 / 2,326 / 9,301, with a slope of 0.1773 tokens/character **fully consistent** across all three backends — o200k counts are approximately 1:1 with these upstreams' visible tokens; differences lie only in the intercept and tool rendering. Additional observations: for terra, adding two messages gave +12 tokens (~6 each), adding one system message gave +5, and adding one empty tool dropped `cached_tokens` from 3,968 to 0 (consistent with tool changes affecting the prefix, but insufficient to determine the upstream's full assembly order).

Back-substitution (record `07c493fa`, estimated tools 3,383 + messages 2,765):

| Backend            | Formula                       | Predicted | Measured |
| ------------------ | ----------------------------- | --------- | -------- |
| gpt-6.1-terra      | 4,094 + 0.85×3,383 + 2,765    | 9,735     | 9,736    |
| deepseek-flash     | 30 + 1.18×3,383 + 1.038×2,765 | 6,892     | 6,890    |
| z-ai/glm-5.3-flash | 12 + 1.11×3,383 + 2,765       | 6,532     | 6,534    |

The error is 1–2 tokens, which only shows this sample fits well and does not prove the baseline is constant or that linear scaling applies to other requests. When switching upstreams or when an upstream changes its tokenizer version, re-measure with this same set of variants and update `PROFILES` (`src/tokens.ts`) accordingly.
