---
'@jannik-stacks/agi': patch
---

`agi answer`, `stop`, `cancel`, `restart` and `resume` take the checkout's loop lock while they drive. While a running loop holds it, they leave the call for that loop and exit instead of driving beside it.
