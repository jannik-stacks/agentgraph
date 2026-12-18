---
'@jannik-stacks/agi': patch
---

GitHub gestures drive runs. Adding the trigger label again after a run ended starts a new run, and an old label event replayed from before the end does not. Reopening an issue that still has the trigger label starts a run. Any trusted start gesture goes on with a run parked by an engine error at its step. A reopen starts each workflow whose trigger label was on the issue, with the trust of its own actor only for labels added before it. Syntax plugins can name a verb's `gesture` for the hints, and `refuse` gets the refused event.
