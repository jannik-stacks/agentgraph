---
'@jannik-stacks/agi': patch
---

`@jannik-stacks/agi/plugins` exports `pollEvery`, `pickReadyEvents` and `takeEachOnce`, and `@jannik-stacks/agi/trackers` exports `startOnClose`. They need only `call` and a plugin folder. `pollEvery(dir, read, { everyMs })` replaces the old `pollEvery(context, read)`. A tracker poll now reads once per pass, so held events are both delivered and taken; an event that waits for a live run stays in the plugin folder past the lookback; a close start whose answer was lost is not started again. Pending closes in an old `closed.json` and the old `intake/handled.jsonl` are no longer read.
