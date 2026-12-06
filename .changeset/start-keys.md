---
'@jannik-stacks/agi': patch
---

A start repeated with the same key returns the run it started, also after a restart, and finishes that run's setup when the engine stopped halfway; the next sync finishes it too. Close, schedule and heartbeat starts carry keys. Runs record `startKey` and `pendingStart`. Tracker plugins built with `makeSubjectHandlers` now place verb calls through the `call.place` request, which every tracker must handle. A start refuses as busy while another process starts a run on the same issue. Until its setup is done, a run holds its issue and calls and workflow tells to it are refused as busy. Tracker plugins built with `makeSubjectHandlers` pick the workflow a sync starts on an unmarked issue through the `subject.start` request.
