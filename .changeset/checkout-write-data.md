---
'@jannik-stacks/agi': patch
---

`subject.write` sends the run's checkout as data and takes back its `head` and `published`, so a tracker served in a container can push. `readLease` is gone. A plugin's `container` setting takes compose-style `volumes`; a tracker in a container that pushes needs the instance data folder listed there.
