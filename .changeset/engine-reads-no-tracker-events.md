---
'@jannik-stacks/agi': patch
---

The engine reads no tracker events. The event inbox, `engine.deliverEvents` and the `eventCursor` field in `run.json` are gone. A tracker plugin finds its own work from `instances.changed`, catches up from its own cursor after downtime and acts through engine commands; a command drives its issue at once. Plain comments reach a running run through `tellRun`, and the tracker plugin adds the note that a comment may not be addressed to the agent. The new engine command `resumeRun({ id })` retries a run that an engine error parked, and the comments example uses it for `/agent:resume`. `tellRun` now reaches a run that an engine error parked, and `startRun` takes a pull request as subject. A label change no longer resumes a run that waits at its limits. Leftover `data/inbox/events.jsonl` files can be deleted.
