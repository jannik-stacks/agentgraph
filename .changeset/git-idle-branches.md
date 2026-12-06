---
'@jannik-stacks/agi': patch
---

The git plugin removes idle run branches itself. The engine sends `git.removeIdleBranches` with its data folder, the workflow branch templates and the subjects it read after each pass; the plugin reads the runs of every instance on the repository with `listRuns` and takes a lock per branch that `workspace.open` also takes.
