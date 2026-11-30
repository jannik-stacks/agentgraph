---
'@jannik-stacks/agi': patch
---

Plugins can be written with `definePlugin({ name, keys, needs, hooks })`. Requests are `Rpc.make` contracts from `effect/rpc`, and a plugin adds its own to the `Requests` registry with a `declare module` block. A required need that no listed plugin or the engine handles fails the load. The shipped `board` plugin uses the new form.
