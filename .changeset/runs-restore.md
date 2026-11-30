---
'@jannik-stacks/agi': patch
---

The data folder is a cache for runs. With the status header the engine sends a checkpoint of each open run and of the newest ended run: identity, step, status, counters, cursors, and wait, routing and branch state, with no free text. A tracker that answers `runs.restore` gives them back, and the engine starts them under the run lock at the start of a full pass, so a loop with a lost data folder goes on at each run's step and does not start finished work again. GitHub keeps them in the issue's status block, sealed to the repository and issue; the folder tracker keeps them in `runs.json`. A `run.json` that does not decode now counts as missing, and a 422 on a body edit no longer stops later header writes.
