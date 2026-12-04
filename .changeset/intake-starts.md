---
'@jannik-stacks/agi': patch
---

The tracker plugin starts runs on a trigger label, a reopen or a board column and stops them when the label goes; the engine no longer reads these events. `startRun` takes `at`. Triggers lose `match`. The tracker reacts with eyes on every start it makes, with or without the `eyes` plugin.
