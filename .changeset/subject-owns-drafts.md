---
'@jannik-stacks/agi': patch
---

`say` is the routed request `subject.say`, which the tracker plugin answers. Drafts travel to trackers as opaque objects with a `kind`. `subject.settle` now also files issues, returns the XL parts to start, and folds aside replies; `subject.create` is gone. The `drafts.freeze` hook returns `{ drafts, verdict? }`: the plugin that owns the run's subject freezes last, sees every other plugin's drafts and returns the verdict on the try. XL children start under an id their filing names, so a replayed start starts nothing.
