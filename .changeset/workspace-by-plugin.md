---
'@jannik-stacks/agi': patch
---

The git mirror and checkouts move out of the engine into a shipped git plugin. Around each step the engine asks it to prepare a workspace folder, save attempts and remove the folder; runs, refs and data folders stay the same.
