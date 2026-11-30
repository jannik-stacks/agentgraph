---
'@jannik-stacks/agi': patch
---

The `pull.read`, `pull.review`, `pull.merge` and `pull.export` contracts and the engine's pull request actions live in `src/plugins/pulls.ts`. Requests in the `subject`, `subjects`, `checkout`, `tracker` and `pull` namespaces route to the tracker.
