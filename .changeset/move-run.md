---
'@jannik-stacks/agi': patch
---

Plugin watches get the engine command `moveRun({ id, move: 'pass' | 'back', why? })`. It passes a run that waits at a human wait step or sends it back; a comment cannot call it.
