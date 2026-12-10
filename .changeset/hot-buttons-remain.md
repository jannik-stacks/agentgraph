---
'@jannik-stacks/agi': patch
---

Read dashboard issue events through the existing typed subjects.events request. Page plugins use call(ReadEvents, { cursor }) instead of readEvents(cursor).
