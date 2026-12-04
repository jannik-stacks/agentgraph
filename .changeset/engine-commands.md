---
'@jannik-stacks/agi': patch
---

Plugin watches get engine commands: `startRun`, `tellRun`, `endSession`, `stopRun`, `restartRun`, `readRun` and `listRuns`, as `context.engine` in process or through `engineRequests` in `needs`. The `schedule` plugin starts its runs with `startRun` and keeps a due slot until the issue's live run ends. Watches no longer deliver `trigger` events; only the selected tracker delivers events.
