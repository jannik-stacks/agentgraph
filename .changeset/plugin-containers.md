---
'@jannik-stacks/agi': patch
---

A `plugins` entry can now name a `./path` or an `npm:` package, and `container: true` or Compose-style keys (`image`, `network_mode`, `mem_limit`, `cpus`, `environment`) run the plugin in its own container. The plugin serves its requests and hooks with Effect RPC over a unix socket, with a per-start secret; the engine binds every call and checks request digests at connect. Every other plugin, including tools, hooks and pages, now runs in the engine process. The plugin service, `makeRemotePlugin` and the JSON manifests are removed.
