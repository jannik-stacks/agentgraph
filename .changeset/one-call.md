---
'@jannik-stacks/agi': patch
---

Every hook, watch, intake and tool context has `call(request, input)`, usable at any time, also after the hook returned. `needs`, `optional`, `engineRequests`, `ReadInstances`, `context.engine` and `need` are gone: import `engine` and call `call(engine.listRuns, { live: true })`, or `call(FindSubjects, { query })`. A call that no plugin handles is refused when it is made, with a `Refused` that names the plugin and the request. Engine commands carry the calling plugin as their origin, and the instance `commands` settings apply to it.
