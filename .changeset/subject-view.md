---
'@jannik-stacks/agi': patch
---

The Studio reads a subject with its related pull request and diff through the new `subject.view` request, which `makeSubjectHandlers` builds from `read` and an optional `readPull`. `pull.read` is no longer a request.
