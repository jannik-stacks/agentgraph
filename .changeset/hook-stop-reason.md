---
'@jannik-stacks/agi': patch
---

A session hook call takes an optional `reason` that names why it stops a running session. The `limits` plugin names `budget`. A call without a reason stops the session as `stalled`, which retries the step once like other engine errors; name `budget` to keep the old handling.
