---
'@jannik-stacks/agi': patch
---

The GitHub and folder trackers now move runs on pull request events themselves. A close stops the live runs on the issue or pull request; an approval, the `approved` label, a merge or a change request calls `engine.moveRun`, `engine.stopRun` or `engine.tellRun` with the workflow's `on` move or the default. Engine change commands take an optional `subject` and `at`, so a move replies on the pull request it came from and keeps the event time. Triggers lose `move`.
