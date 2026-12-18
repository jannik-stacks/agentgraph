---
'@jannik-stacks/agi': patch
---

Runs can be archived. The engine commands `archiveRun({ id })` and `unarchiveRun({ id })` and the verbs `agi archive <run id>` and `agi unarchive <run id>` set and clear `archived` on an ended run. Every other command on an archived run is refused. `on: archived` is a built-in `on` key: each archive starts the workflows that have it on the run's subject, so a retro can run after an archive.
