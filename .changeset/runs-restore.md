---
'@jannik-stacks/agi': patch
---

The data folder is a cache for runs. With the status header the engine sends a checkpoint of each open run, of each ended run with pending checks and of the newest ended run: identity, step, status, counters, cursors, end time, and wait, routing and branch state, with no free text. When the data folder holds no runs, a tracker that answers `runs.restore` gives them back and the engine starts them under the run lock, so a loop with a lost data folder goes on at each run's step and does not start finished work again. While the restore fails, no trigger starts a run. GitHub keeps them in the issue's status block, sealed to the repository and issue, and drops an open checkpoint when the issue carries an ended status label; the folder tracker keeps them in `runs.json`. A `run.json` that does not decode counts as missing, and a 422 on a body edit skips only that edit.
