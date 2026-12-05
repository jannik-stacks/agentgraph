---
'@jannik-stacks/agi': patch
---

The tracker files issues. `makeSubjectHandlers` builds `subject.create` from `write`, `read` and `find`: the engine sends the issue proposals with their operation keys and the run's recorded outcomes, and the tracker checks, files, links and summarizes them and names the parts to triage again. `subject.findWrite` is no longer a request; `findWrite` stays a handler the tracker runs before its own writes.
