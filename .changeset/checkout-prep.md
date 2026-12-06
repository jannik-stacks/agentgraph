---
'@jannik-stacks/agi': patch
---

The tracker plugin picks the checkout: `checkout.base` now takes the run, its subject read and the instance's runs, and answers with the base, the ref, the branch, the stack base and the feedback after a closed pull request, whose read it asks the engine for with `need`. A tracker gives `makeSubjectHandlers` its plain `base` read as before.
