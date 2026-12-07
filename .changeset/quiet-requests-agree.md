---
"@jannik-stacks/agi": patch
---

Reject duplicate request handlers at plugin load, naming the request and both plugins. Derive the tracker from its subject handler and refuse subjects owned by another tracker before invoking it.
