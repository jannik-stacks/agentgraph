---
'@jannik-stacks/agi': patch
---

`definePlugin` takes `tools`. An agent selects one by plugin-qualified name, such as `tools: [github.openPr]`; the harness sees `github_openPr`. Plugins in a group or container offer tools too. The github and folder trackers offer `openPr`, which opens the pull request when the step passes, and take `ensure: [openPr]` in settings, on a workflow or on a step, so the tracker opens a missing pull request itself.
