---
'@jannik-stacks/agi': patch
---

`checkout.token` answers with a scoped credential, `{ url, header }`, instead of a bare token. The engine builds the git fetch environment from it and refuses any other key. The GitHub tracker sends its own URL and extraheader value.
