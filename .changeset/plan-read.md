---
'@jannik-stacks/agi': patch
---

The `pulls()` plugin now answers `plan.read` and `follow.read`. `plan.read` gives a run its plan: the branch it publishes to, the closed pull request it replaces, the lines under its pull request body, why it waits and the stack base it builds on. The engine stores the plan on the run, and the prompt, the wait question and the proposal checks read it. `follow.read` says where a stacked run follows its parent; the engine leaves the follow to the next pass when the run's branch or stack base changed since it read the answer. Without the plugin, a run keeps its saved branch, or works without one, and never stacks or waits on other issues.
