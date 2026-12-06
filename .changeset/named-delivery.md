---
'@jannik-stacks/agi': patch
---

Every queued call now records the run it was queued for, and only that run takes it; a change to the router, the comment workflows or `commands` after queueing no longer moves or refuses it. A call whose id is already queued in a run of its subject returns that run, so a retried call is not refused by the run's later state. A stop that names no run stays without `run` and goes to the run whose trace holds it. A retried `resume` still checks `commands`. Before you update, stop intake and let the engine handle every unhandled call other than a stop without `run` in a live run or a run with pending comments.
