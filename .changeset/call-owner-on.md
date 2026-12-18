---
'@jannik-stacks/agi': patch
---

The engine fixes the owner of a call once, before it gates or queues it, and keeps where the call was made as `on` on the call and its event. A call on a pull request now skips a run on that pull request itself when it picks the owner, as tracker comments already did, and a `tell` that names a pull request reaches the run whose branch heads it. A call that arrives with `on` is refused when its `issue` names another owner. Before you update, stop intake and let the engine handle every queued call that sits in a run on another subject than the call's own; the engine no longer moves such calls.
