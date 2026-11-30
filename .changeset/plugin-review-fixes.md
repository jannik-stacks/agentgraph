---
'@jannik-stacks/agi': patch
---

A plugin can call only the requests it lists in `needs`, and a hook can no longer change the subject the next request sees. A plugin service that listens on `AGENTGRAPH_PLUGIN_PORT` needs `AGENTGRAPH_PLUGIN_SECRET`, and a hook or request call must name its caller, subject and operation.
