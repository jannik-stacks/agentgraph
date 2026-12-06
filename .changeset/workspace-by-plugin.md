---
'@jannik-stacks/agi': patch
---

The git mirror and checkouts move out of the engine into a git module in `src/plugins/git.ts`. It is not a listed plugin yet. The engine opens a workspace with a `workspace.open` request and ends it with `workspace.close`; the module saves the run's work on close. Runs, refs and data folders stay the same.
