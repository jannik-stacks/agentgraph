---
"@jannik-stacks/agi": patch
---

Reduce GitHub polling requests by sharing subject reads within each pass, reading only changed pull histories, bounding polling lookback, and keeping completed label discoveries across retries.
