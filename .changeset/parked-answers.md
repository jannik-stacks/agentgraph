---
'@jannik-stacks/agi': patch
---

A reply or a router's tell to a run parked by an engine error now wakes it, and the reply text becomes its retry feedback.
A stopped work run keeps the issue status `stopped` when a later router run ends done.
`agi answer` goes to the parked work run before a parked retro, and starts no router for it.
A stop with a reason starts one retro, for the run end, instead of two.
