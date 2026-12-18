---
'@jannik-stacks/agi': patch
---

A sync pass reads the tracker again after any write that lands, including the writes of a settled plan, so later looks in the pass see them.
