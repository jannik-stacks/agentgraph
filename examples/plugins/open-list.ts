import { makePlugin } from '@jannik-stacks/agi/plugins';
import { Effect } from 'effect';
import { findSubjects } from '../../src/subjects.ts';

export default makePlugin({
  name: 'open-list',
  cli: {
    'open-list': {
      what: 'print the open issues, one per line',
      run: async (_, host) => {
        const open = await Effect.runPromise(findSubjects({ state: 'open' }).pipe(Effect.provide(host.layer())));
        for (const { number, title } of open) console.log(`#${number} ${title}`);
      },
    },
  },
});
