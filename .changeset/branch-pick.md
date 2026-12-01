---
'@jannik-stacks/agi': patch
---

The `pulls()` plugin now also answers `branch.pick`: where a run starts or continues its work, which stack base it builds on, why it waits, the fresh branch after a closed pull request, and where a stacked run follows its parent. The engine keeps only the git work. Without the plugin, a run keeps its saved branch, or works without one like a workflow without a `branch` template, and never stacks or waits on other issues.
