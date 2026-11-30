---
'@jannik-stacks/agi': patch
---

A plugin can call only the requests it lists in `needs`, and a hook can no longer change the subject the next request sees. A plugin service that listens on `AGENTGRAPH_PLUGIN_PORT` needs `AGENTGRAPH_PLUGIN_SECRET`, and a hook or request call must name its caller, subject and operation.

Passing an argument to a shipped plugin such as `limits({ max })` now fails the load and names the setting to use instead, such as `limits-max`. Migration 7 says the same for an old `plugins.limits.max`.

A declared request error, such as a plain string, now crosses a plugin service unchanged.

An `events` hook restarts after an invalid item or a failed delivery, reads its plugin settings key, and stopping its watch aborts the requests it waits on. `definePlugin` rejects a stream other than `events`, a request listed twice or without a hook, and a schema check its digest cannot represent.

A served plugin manifest with a field this engine does not know fails the load.
