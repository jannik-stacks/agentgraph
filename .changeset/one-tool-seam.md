---
'@jannik-stacks/agi': patch
---

Plugin tools come only from `definePlugin({ tools })`; `makePlugin` loses `tools` and the `tool()` helper is gone. `definePlugin` declares `env` names, and a tool's `run` gets the calling `session`, the attempt that was in progress when the session opened, the declared `env`, the `repo` and `files` with `read` and `write`. Judge sessions get their agent's tools too.
Checks run after a run ended see the drafts and proposals the last attempt froze, kept per attempt outside the trace.
