---
'@jannik-stacks/agi': patch
---

A plugin group gets its plugins' settings with each call instead of once at start, so registries with other settings share one process.
