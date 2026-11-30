---
'@jannik-stacks/agi': patch
---

A plugin's `needs` now call the plugin that handles the request, in the engine or through a plugin service. One handler table is built at load. Two handlers, a missing required handler, or a schema mismatch fails the load. Payloads, results and errors are checked against the request, and a `Refused` keeps its tag across a service. The engine binds the caller, subject and operation. The github plugin now handles `board.setField`.
