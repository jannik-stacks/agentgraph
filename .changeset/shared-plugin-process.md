---
'@jannik-stacks/agi': patch
---

A plugin entry without `group` or `container` runs in the group `shared`, one node process next to the engine. `board`, `limits` and `schedule` run there by default; the process starts on the first call to one of them, so a verb that calls no plugin starts none. A module key under `plugins` is no longer imported into the engine, and one that defines tools, syntax, triggers, a page, CLI verbs or a runner fails the load. A plain process group that does not start within 30 seconds is killed.
