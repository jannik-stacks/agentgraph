---
'@jannik-stacks/agi': patch
---

`@jannik-stacks/agi/plugins` exports `findSubjects`, `spendMeasures` and `PositiveInt`, so a plugin can read subjects in a CLI verb, watch the spend total and check an issue number without importing engine internals.
