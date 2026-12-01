---
'@jannik-stacks/agi': patch
---

A `./path` or `npm:` plugin may define its own `watch`; it runs in the plugin process, reads instances with their `repo` and `every`, and delivers through the new `watch.deliver` request.
