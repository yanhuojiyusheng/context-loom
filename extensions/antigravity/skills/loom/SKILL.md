---
name: loom
description: >-
  Check Context Loom status, sync the current Google Antigravity session, open or
  return the Context Loom web dashboard URL, or manage the local Context Loom server.
  Use when the user invokes /loom (including /loom status, /loom open, /loom sync,
  /loom start, /loom stop, /loom restart, or /loom help) or asks to open or inspect
  the current conversation in Context Loom.
---

# Context Loom (`/loom`)

Use the bundled helper script [scripts/loom.mjs](./scripts/loom.mjs) to interact with the locally running Context Loom loopback server (`http://127.0.0.1:18900` by default, or `LOOM_URL` if set to a loopback `http://127.0.0.1:<port>` / `http://localhost:<port>` origin).

## Subcommands

Parse the user's `/loom` arguments (defaulting to `status` when omitted):

- `/loom` or `/loom status` — check local Context Loom server health, sync the current conversation if online, and report the direct dashboard URL.
- `/loom open` — sync the current conversation, open the session in the browser when possible, and print the direct dashboard URL (`http://127.0.0.1:18900/?session=<conversationId>`).
- `/loom sync` — trigger an immediate Antigravity transcript sync for the current session and surface roots.
- `/loom start` / `/loom stop` / `/loom restart` — start, stop, or restart the local Context Loom background service via the `loom` CLI.
- `/loom help` — print available `/loom` subcommands.

## Steps

1. Resolve the absolute path to `scripts/loom.mjs` next to this `SKILL.md` file.
2. Read the current `Conversation ID` and active workspace directory (`cwd`) from `<user_information>` when available.
3. Run the helper script with the requested subcommand:

   ```sh
   node <path-to-plugin>/skills/loom/scripts/loom.mjs <subcommand> \
     --conversation <conversation-id> \
     --cwd <workspace-path>
   ```

   - Omit `--conversation` or `--cwd` if unavailable.
   - If the command fails with a sandbox network error (`EPERM` / `EACCES`) when probing `127.0.0.1`, retry outside the sandbox if permitted, or report the direct dashboard URL (`http://127.0.0.1:18900/?session=<conversation-id>`) clearly to the user.
4. Present the script output concisely to the user, including the clickable session dashboard URL when Context Loom is running (or instructions to run `loom` / `npx context-loom` if offline).
