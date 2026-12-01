---
'@jannik-stacks/agi': patch
---

A split child issue that was filed but not yet linked when the engine stopped now gets linked to its parent on replay. If the parent cannot be checked, the child already has another parent, or the tracker works from a fork, replay keeps the child as it is and says why.
