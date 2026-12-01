import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makePlugin } from '@jannik-stacks/agi/plugins';

const event = { id: 'loop', issue: 7, kind: 'trigger' as const, actor: 'looper', bot: true, trusted: true, at: '' };

export default makePlugin({
  name: 'looper',
  watch: async ({ readInstances, deliver, files }) => {
    for (const { name, repo } of await readInstances()) {
      const result = await deliver({ instance: name, events: [{ ...event, actor: repo }], sweep: true });
      mkdirSync(files.dir, { recursive: true });
      writeFileSync(join(files.dir, 'delivered'), JSON.stringify(result));
    }
    return async () => writeFileSync(join(files.dir, 'stopped'), 'true');
  },
});
