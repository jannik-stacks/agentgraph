---
'@jannik-stacks/agi': patch
---

While a loop holds the checkout, `agi answer`, `stop`, `cancel`, `restart` and `resume` record the call for the loop and exit instead of driving the run alongside it.
