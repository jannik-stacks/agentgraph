---
'@jannik-stacks/agi': patch
---

Retry transient tracker restoration failures without dropping the served instance, and report them through the hook's declared error schema.
