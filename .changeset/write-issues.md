---
'@jannik-stacks/agi': patch
---

Trackers file a run's issue proposals in one `subject.writeIssues` request, which `makeSubjectHandlers` answers from the tracker's `read`, `find`, `write` and `findWrite`. A retry finds earlier posts through `findWrite` instead of the run trace.
