---
'@jannik-stacks/agi': patch
---

Tracker writes are requests now. A tracker's service lists `writes` handlers for `subject.write`, `subject.findWrite`, `subject.setStatus` and `subject.setHeader` instead of the `apply`, `findPost`, `status` and `writeStatusHeader` methods. The engine journals each receipt under its operation id, and a retry asks the tracker to find the operation before it posts again; questions are covered too.
