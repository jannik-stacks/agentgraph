---
'@jannik-stacks/agi': patch
---

Git is a plugin. `git()` answers `workspace.open`, `workspace.close` and the `git.*` requests for snapshots, diffs and branches, so it can run in process or served in a plugin group. List `git()` in the `plugins` of `agentgraph.config.ts`.
