---
'@jannik-stacks/agi': patch
---

The claude harness reports token usage after each assistant message instead of only when the session ends, so a run's token and cost limits can stop it mid-session.
