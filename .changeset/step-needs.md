---
'@jannik-stacks/agi': patch
---

A workflow step lists the earlier steps whose reports it reads in `needs`, and adjacent steps with the same `needs` run together on one checkout. `carry` is gone: `carry: true` on a step becomes `needs: [<that step>]` on the step after it.
