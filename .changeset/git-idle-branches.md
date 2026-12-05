---
'@jannik-stacks/agi': patch
---

The git plugin removes idle run branches itself. The engine sends `git.removeIdleBranches` with the workflow branch templates after each pass; the plugin reads runs with `listRuns` and takes a lock per branch that `workspace.open` also takes.
