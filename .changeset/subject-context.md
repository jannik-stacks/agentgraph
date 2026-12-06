---
'@jannik-stacks/agi': patch
---

Tracker text in prompts comes from the tracker plugin: `makeSubjectHandlers` answers a new `subject.context` request with the issue context, the request, news, the filed-issues line and the aside lines, from the reads the engine already made. It also renders what a moved base gained from the git log and diff the engine sends. Prompt wording is unchanged.
