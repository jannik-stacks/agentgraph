import { findSubjects, definePlugin } from '@jannik-stacks/agi/plugins';
import { Effect } from 'effect';

export default definePlugin({
  name: 'open-list',
  cli: {
    'open-list': {
      description: 'print the open issues, one per line',
      run: async (_, host) => {
        const open = await Effect.runPromise(findSubjects({ state: 'open' }).pipe(Effect.provide(host.layer())));
        for (const { number, title } of open) console.log(`#${number} ${title}`);
      },
    },
  },
});
