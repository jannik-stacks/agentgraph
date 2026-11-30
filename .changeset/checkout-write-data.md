---
'@jannik-stacks/agi': patch
---

`subject.write` sends the run's checkout as data and takes back its `head` and `published`, so a tracker served in a container can push. `readLease` is gone. A container plugin that handles `subject.write` gets the instance data folder mounted.
