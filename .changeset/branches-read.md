---
'@jannik-stacks/agi': patch
---

The new `pulls()` plugin answers `branches.read`: for each run, the branch it publishes to and the pull requests on it. The engine asks it once per sync or scan pass instead of finding pull requests itself. List `pulls()` in the config's plugins, as the shipped config does; without it, no run has a pull request.
