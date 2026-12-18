---
'@jannik-stacks/agi': patch
---

Plugins get the engine command `writeTrace({ id, instance?, data })`, which appends `{ at, step, plugin, data }` to a run's trace. Session watches can count these lines with a measure. The tracker intake traces its reaction and the column mark label again.
