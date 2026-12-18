---
'@jannik-stacks/agi': patch
---

The tracker plugin decides holds: the engine sends one `runs.held` request per sync with the open listing and the running runs, and keeps each held run running with the reason the plugin gives.
