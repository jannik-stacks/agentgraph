---
'@jannik-stacks/agi': patch
---

The `limits` plugin uses `definePlugin` and hooks the new `session.checked` request. Its ceiling moves from `limits({ max })` in the config to the `limits-max` key in `settings.yaml`; without it, a trusted `agent:usd-per-run` label has no ceiling. Migration 6 now moves `limits.max` and `plugins.limits.max` to `limits-max`.
