---
"@jannik-stacks/agi": patch
---

Plugins return a wait reason from session checks. Runs recheck under their lock and continue automatically when all checks pass, preserving workflow input.
