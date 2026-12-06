---
'@jannik-stacks/agi': patch
---

`subject.context` gets the run's calls from outside the run in `read.calls` and adds them to the timeline itself, as `mergeCalls` does. Session hooks and recorded events now see the tracker timeline as read, without those calls.
