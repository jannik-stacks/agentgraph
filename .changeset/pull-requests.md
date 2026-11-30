---
'@jannik-stacks/agi': patch
---

Pull requests and item data are tracker requests: `pull.read`, `pull.review`, `pull.merge`, `pull.export`, `subject.close`, `subject.readData` and `subject.writeData`. The engine finds the branch from its runs and passes it along, so tracker plugins no longer read the data folder. A stacked pull follows only when the branch head still matches the tip it read before taking the run lock.
