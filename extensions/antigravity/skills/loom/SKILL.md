---
name: loom
description: >-
  Check Context Loom status, sync the current Google Antigravity session, open or
  return the Context Loom web dashboard URL, or manage the local Context Loom server
  (/loom [status|open|sync|start|stop|restart|help]).
---
<!-- context-loom:slash-command -->
# Context Loom (`/loom`)

When the `context-loom` plugin's `PreInvocation` hook is active, `/loom` is handled
locally before the model is invoked. If this skill ever runs directly in the model loop
(for example when the plugin hook is disabled), run the bundled helper script:

```sh
node ~/.gemini/config/plugins/context-loom/loom.mjs <subcommand> \
  --conversation <conversation-id> \
  --cwd <workspace-path>
```

Supported subcommands: `status` (default), `open`, `sync`, `start`, `stop`, `restart`, `help`.
Pass `Conversation ID` and active workspace directory (`cwd`) from `<user_information>` when available, then return the script output concisely.
