---
'@jannik-stacks/agi': patch
---

`status.changed` now gets `{ run, from? }` for every run write, before the next step starts, and may return `{ watch }`; the engine calls it again when the watch's pass flips on a trace append. Issue status, labels, the status header and questions move into the tracker plugins. Label names move from `status:` to `plugins.github.status` or `plugins.folder.status`. A parked run keeps its engine error as `reason`.
