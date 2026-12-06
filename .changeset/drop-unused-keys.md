---
'@jannik-stacks/agi': patch
---

Remove unused graph keys: `on.issues.branches`, the settings `milestone`, the workflow-level `agent`, `on.feedback.restarts` and `reads` on run steps. A graph that sets one fails to load. A workflow without `steps` still runs the graph's only agent; name a step to pick one of several.
