---
'@jannik-stacks/agi': patch
---

The folder tracker finds its own work from its `instances.changed` hook, so it also starts runs when served in its own process; it has no `intake` any more. Its poll waits until an issue is quiet for a second before it starts work, except on the first read, which the foreground and `agi loop --once` see. `startRun` has no `at`: a run starts now, and the engine checks for a live run and creates the new one under one issue lock, so two starts at once make one run. Two workflows started by one event run one after the other. `instances.changed` and `readInstances` carry each instance's `tracker`. `takeStartEvents` replaces the folder's use of `makeIntake`. The folder's start state moves from `plugins/folder/intake/` to `plugins/folder/<instance name>/`; the old folder is not read.
