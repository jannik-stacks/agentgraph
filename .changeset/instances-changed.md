---
'@jannik-stacks/agi': patch
---

Plugins that run their own loop handle the `instances.changed` hook instead of streaming `events`. The engine sends the served instances on serve and unserve and `[]` on stop, and resends the last list after a served plugin restarts. `repeatPass` runs such a loop. `agi loop --once` and a foreground drive now run one pass of these hooks and start `on: closed` workflows. The `schedule` plugin keeps a refused first slot due across a restart.
