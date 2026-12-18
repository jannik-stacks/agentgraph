---
'@jannik-stacks/agi': patch
---

A run now saves `subject: { plugin, id }` instead of `issue`, and hooks read the subject from their context instead of an `issue` field in the input.
