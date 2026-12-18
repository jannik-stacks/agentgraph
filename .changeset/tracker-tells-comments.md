---
'@jannik-stacks/agi': patch
---

The tracker plugin hands each trusted plain comment to its owner run with `tellRun` (now with `comment` and `under`) and reacts with eyes itself. The engine no longer picks owners for comments, keeps no `owned` trace lines, and drops the `delivery` hook, the `eyes` plugin and the `asideRun` request. An ended run still answers a queued comment in a side session. Remove `eyes()` from plugin lists; comments waiting in old `owned` lines are not answered.
