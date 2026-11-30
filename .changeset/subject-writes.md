---
'@jannik-stacks/agi': patch
---

Tracker writes are requests like reads: `subject.write`, `subject.findWrite`, `subject.setStatus` and `subject.setHeader`, built with `makeSubjectHandlers`. A write that changes the checkout gets a lease the engine holds for the length of the write, read with `readLease(checkout, host)` through the host the engine passes. `subjects.find` honours every filter and its limit. Runs record the listed tracker plugin as their subject's plugin, a replayed status posts a question once, and plugin tools get the run subject.
