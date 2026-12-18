---
'@jannik-stacks/agi': patch
---

Comment commands leave the engine. The `comments` plugin moves to `examples/plugins/comments.ts`, and the default config lists no syntax plugin, so plain trusted comments answer runs and other verbs come from the CLI or a syntax plugin, such as one that reads labels. The `issue_comment` and `comment` keys move to `defaults`. A syntax's `gesture` now only names how a person does a verb: every verb stays callable, and hints read the gesture, else the formatted call, else the `agi` command.
