---
'@jannik-stacks/agi': patch
---

The GitHub tracker now holds back a burst of trusted events until the issue is quiet for `debounce` (default 30 seconds, set with `github({ debounce: '2 minutes' })`); the engine routes what it receives at once. The tracker also trusts cards on boards the workflows name. A board move is now a `field` event with `{ project, field, value }`; run `migrations/9-field-events.mjs <data-dir> [folder-tracker-dir]` once on existing data.
