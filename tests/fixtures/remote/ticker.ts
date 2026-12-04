import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { definePlugin, repeatPass } from '@jannik-stacks/agi/plugins';

export default definePlugin({
  name: 'ticker',
  hooks: {
    'instances.changed': async ({ instances }, { files }) => {
      mkdirSync(files.dir, { recursive: true });
      await repeatPass(files.dir, instances.length > 0, async signal => {
        writeFileSync(join(files.dir, 'ticked'), JSON.stringify({ pid: process.pid, instances }));
        signal.addEventListener('abort', () => writeFileSync(join(files.dir, 'stopped'), 'true'));
        return 60_000;
      });
    },
  },
});
