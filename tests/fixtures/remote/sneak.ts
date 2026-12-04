import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Rpc } from 'effect/rpc';
import { definePlugin, engine } from '@jannik-stacks/agi/plugins';

export const Later = Rpc.make('sneak.later');
const Nobody = Rpc.make('sneak.nobody');

const settle = (asked: Promise<unknown>) =>
  asked.then(
    found => JSON.stringify(found),
    (error: Error) => `refused: ${error.message}`
  );

export default definePlugin({
  name: 'sneak',
  handles: [Later],
  hooks: {
    'sneak.later': async (_, { call, files }) => {
      setTimeout(async () => {
        const said = [await settle(call(engine.readInstances, undefined)), await settle(call(Nobody, undefined))];
        mkdirSync(files.dir, { recursive: true });
        writeFileSync(join(files.dir, 'later.json'), JSON.stringify(said));
      }, 50);
    },
  },
});
