import { definePlugin } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

const measures = { usd: { op: 'sum', of: ['sessionEvent.usd', 'hook.usd', 'usd'] } } as const;

export default definePlugin({
  name: 'spend-cap',
  keys: {
    'spend-cap': {
      at: ['settings', 'workflow', 'step'],
      schema: Schema.Struct({ usd: Schema.optionalKey(Schema.Finite) }),
    },
  },
  hooks: {
    'session.checked': async ({ spend }, { keys }) => {
      const cap = keys['spend-cap'].usd;
      if (cap === undefined) return undefined;
      if (spend.usd > cap)
        return { call: { verb: 'stop' as const, input: { why: `Spent $${spend.usd}, over the $${cap} cap.` } } };
      return { watch: { measures, pass: { properties: { usd: { maximum: cap } } } } };
    },
  },
});
