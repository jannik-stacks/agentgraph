---
'@jannik-stacks/agi': patch
---

The engine no longer reads `/agent` commands from comment text, and plugins no longer supply a `syntax`. The comments example is a `definePlugin` plugin: its `comments.readComment` request takes a comment body and calls `tellRun`, `stopRun`, `endSession`, `restartRun` or `moveRun` on the newest live run of the subject. Hints to the agent always name the `agi` command.
