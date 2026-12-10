---
'@jannik-stacks/agi': patch
---

Separate plugin groups by registry so callbacks reach their own host. Failed plugin and graph loads stop the groups they started and keep plugin data.
