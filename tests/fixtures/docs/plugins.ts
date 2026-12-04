import { definePlugin, engine } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

const Settings = Schema.Struct({ prefix: Schema.String });

export default definePlugin({
  name: 'notes',
  keys: { notes: Settings },
  hooks: {
    'status.changed': async ({ to }, { keys: { notes }, call, log }) => {
      const live = await call(engine.listRuns, { live: true });
      log(`${notes.prefix}: ${to}, ${live.length} live runs`);
    },
  },
});
