---
"@jannik-stacks/agi": patch
---

Reduce GitHub polling requests by sharing subject reads within each pass, reading only changed pull histories, and keeping completed label discoveries across retries. Honor saved cursors and fall back to the earliest active run start when no cursor exists.
