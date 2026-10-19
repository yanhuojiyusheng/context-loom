# Context Loom

Context Loom is a context optimization project for AI coding agents. It aims to reduce the tokens sent to models while preserving the original conversation for users.

The project is designed to support multiple agents. Development starts with a native pi extension; pi is the first development host, not the product boundary.

## Core idea

Keep the conversation shown to the user unchanged, while preparing a smaller, optimized context for the model. Transformations should preserve task-relevant meaning, and the original content should remain available for inspection and recovery.

Initial experiments will focus on deterministic, format-aware reductions such as removing redundant command output. Any transformation must be evaluated for both token savings and changes to model-visible information; “no effect on quality” is a goal to verify, not an assumption.

## Project status

Early development. The repository currently contains only this project overview. pi is the first target; support for other agents is a future goal.
