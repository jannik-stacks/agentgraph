---
'@jannik-stacks/agi': patch
---

A `definePlugin` hook can stream: a request made with `stream: true` takes an `async function*`, which stops when its `signal` aborts. Keys can name their place, such as `{ at: ['on'], schema }`. The shipped `schedule` plugin uses the new form and yields its slots on the `events` stream, and the package build now ships it.
