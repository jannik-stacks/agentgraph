import { definePlugin, spendMeasures } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

const measures = ['usd', 'input', 'output'] as const;
const Cap = Schema.optionalKey(Schema.Finite);

export default definePlugin({
  name: 'spend-cap',
  keys: {
    'spend-cap': {
      at: ['settings', 'workflow', 'step'],
      schema: Schema.Struct({ usd: Cap, input: Cap, output: Cap }),
    },
  },
  hooks: {
    'session.checked': async ({ spend }, { keys }) => {
      const caps = keys['spend-cap'];
      const capped = measures.flatMap(m => (caps[m] === undefined ? [] : [[m, caps[m]] as const]));
      if (capped.length === 0) return undefined;
      const over = capped.find(([m, cap]) => spend[m] > cap);
      if (over) {
        const [m, cap] = over;
        const why = `Spent ${spend[m]} ${m}, over the cap of ${cap}.`;
        return { call: { verb: 'stop' as const, input: { why }, reason: 'budget' as const } };
      }
      const properties = Object.fromEntries(capped.map(([m, cap]) => [m, { maximum: cap }]));
      return { watch: { measures: spendMeasures, pass: { properties } } };
    },
  },
});
