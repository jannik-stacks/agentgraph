---
'@jannik-stacks/agi': patch
---

A tracker plugin may serve `intake(context)`, which reads since its cursor and acts through engine commands. The GitHub and folder trackers serve one that takes no event yet; their watches run it, and the CLI runs it once before a foreground run and before `agi loop --once`.
