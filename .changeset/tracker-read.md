---
'@jannik-stacks/agi': patch
---

Trackers describe themselves through the `tracker.read` request (`origin`, `mirror`, `links`, `local`) and hand out checkout tokens through `checkout.token`. Plugins no longer set a `tracker` factory; the tracker is the plugin that handles `subject.read`. `makePlugin` takes `needs` as request objects directly, so `definePlugin(...).needs` is no longer needed.
