---
'@jannik-stacks/agi': patch
---

Session hooks get the run's input and output token counts in `spend.input` and `spend.output`, and `spendMeasures` sums them, so a hook can watch and cap tokens. The spend-cap example caps `usd`, `input` and `output`.
