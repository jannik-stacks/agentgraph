---
'@jannik-stacks/agi': patch
---

`definePlugin` takes `tools`. An agent selects one by plugin-qualified name, such as `tools: [github.openPr]`; the harness sees `github_openPr`. Plugins in a group or container offer tools too. The github and folder trackers offer `openPr`, which opens the pull request when the step passes, and take `ensure: [openPr]` in settings, on a workflow or on a step, so the tracker opens a missing pull request itself. They also offer `comment`, `label`, `react`, `field`, `issue` and `merge`, written when the step passes, and `ensure` takes `comment` and `label`. A failed write is tried again on the next poll. Plugin key blocks in settings, a workflow and a step now merge field by field, and a run keeps the report of every passed step.
