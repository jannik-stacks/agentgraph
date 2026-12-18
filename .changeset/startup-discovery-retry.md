---
'@jannik-stacks/agi': patch
---

Keep GitHub event polling moving when startup label discovery fails. Bound discovery attempts and retry with backoff without sharing search rate limit waits with normal reads.
