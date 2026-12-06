---
'@jannik-stacks/agi': patch
---

Every queued call now records the run it was queued for, and only that run takes it; a change to the router, the comment workflows or `commands` after queueing no longer moves or refuses it. A call whose id is already queued in a run of its subject returns that run, so a retried call is not refused by the run's later state. A call the engine queued on a run it picked, not one the call named, carries `placed: true`. Before you update, stop intake and let the engine handle every unhandled call without `run` in a live run or a run with pending comments.
