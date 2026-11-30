---
'@jannik-stacks/agi': patch
---

The data folder is a cache for open runs. The engine sends the records of open runs with the status header, and a tracker that answers `runs.restore` gives them back, so a loop with a lost data folder goes on at each run's step. GitHub keeps them sealed in the status header, the folder tracker in `runs.json`. A `run.json` that does not decode now counts as missing.
