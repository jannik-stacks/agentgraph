---
'@jannik-stacks/agi': patch
---

A retro is an ordinary workflow: `on: closed` starts it on an issue a run worked on when that issue closes, also through a merged pull request, and `on: schedule` runs it on a timer. `on: feedback` is gone and fails graph load. A run that starts after its issue closed posts no status there, and a start may name a closed issue.
