---
'@jannik-stacks/agi': patch
---

Plugin watches get the engine command `asideRun({ id, text })`, which answers text in an aside session of the run. Runs returned by engine commands carry their `branch`.
