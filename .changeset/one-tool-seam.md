---
'@jannik-stacks/agi': patch
---

Plugin tools come only from `definePlugin({ tools })`; `makePlugin` loses `tools` and the `tool()` helper is gone. A tool's `run` gets the calling `session` and the attempt that was in progress when the session opened.
Checks run after a run ended see the drafts and proposals the step froze.
