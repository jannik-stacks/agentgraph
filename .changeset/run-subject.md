---
'@jannik-stacks/agi': patch
---

A run now saves `subject: { plugin, id }` instead of `issue`, and hooks read the subject from their context instead of an `issue` field in the input. Run `migrations/8-run-subject.mjs <data-dir> <github|folder>` once per instance data dir to move saved runs and traces.
