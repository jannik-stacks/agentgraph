---
'@jannik-stacks/agi': patch
---

Plugin tools come only from `definePlugin({ tools })`; `makePlugin` loses `tools` and the `tool()` helper is gone. `definePlugin` declares `env` names, and a tool's `run` gets the calling `session`, the attempt that was in progress when the session opened, the declared `env`, the `repo` and `files` with `read` and `write`. Judge sessions get their agent's tools too.
Checks run after a run ended see the drafts and proposals the attempt on the run record froze, kept per attempt outside the trace. Declared env values are redacted from tool results, errors and the trace. The run record keeps the ID of its last attempt, and a tool call whose attempt has ended gets no `run.attempt`.
