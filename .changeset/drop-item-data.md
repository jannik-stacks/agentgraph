---
'@jannik-stacks/agi': patch
---

Remove plugin item data: the `data` plugin field, the hook `data` context, the `subject.readData` and `subject.writeData` requests and the hidden data section in GitHub issue bodies. A plugin keeps its own data in its files folder.
