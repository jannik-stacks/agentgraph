---
'@jannik-stacks/agi': patch
---

`status.changed` now gets `{ run, from? }` after the run is saved, when it starts or its status, step, wait or reason changes, before the next step starts, and may return `{ watch }`; the engine calls it again when the watch's pass flips on a trace append. Issue status, labels, the status header and questions move into the tracker plugins. Label names move from `status:` to `plugins.github.status` or `plugins.folder.status`. A parked run keeps its engine error as `reason`. `writeChangedStatus(run, context, send)` from `@jannik-stacks/agi/plugins` calls `send` when the issue status changed and marks it shown once `send` succeeds.
