---
'@jannik-stacks/agi': patch
---

A `plugins` entry takes `group: <name>`; plugins with the same group share one process, or one container when they set the same `container`. A group that exits starts again on the next call, and the engine stops its groups and removes their sockets when it exits. Group stderr lines carry the group name.
