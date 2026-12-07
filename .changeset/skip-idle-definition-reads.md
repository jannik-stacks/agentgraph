---
"@jannik-stacks/agi": patch
---

Skip workflow restoration for idle runs with no saved workspace or stacked-base work. Historical completed runs no longer block an idle scan merely because their workflow snapshot is absent.
