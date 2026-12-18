---
'@jannik-stacks/agi': patch
---

The engine sends the refusal of a call it did not answer to `subject.write` as a `refuse` draft with `why` and `under`. `makeSubjectHandlers` renders it as the same comment as before, so trackers built on it see no change; a tracker that handles `subject.write` itself must render it.
