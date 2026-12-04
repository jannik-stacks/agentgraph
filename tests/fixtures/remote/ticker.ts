import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { definePlugin } from '@jannik-stacks/agi/plugins';

const event = { id: 'tick', issue: 7, kind: 'label' as const, label: 'go', actor: 'ticker', bot: true, trusted: true, at: '' };

export default definePlugin({
  name: 'ticker',
  hooks: {
    async *events(_, { files, signal }) {
      try {
        yield { instance: 'a', event };
        await new Promise(resolve => signal.addEventListener('abort', resolve));
      } finally {
        mkdirSync(files.dir, { recursive: true });
        writeFileSync(join(files.dir, 'stopped'), String(signal.aborted));
      }
    },
  },
});
