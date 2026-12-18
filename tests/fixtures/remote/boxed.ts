import { Effect } from 'effect';
import { makeSubjectHandlers } from '@jannik-stacks/agi/trackers';

export default {
  name: 'boxed',
  needs: {},
  handles: makeSubjectHandlers({
    read: () => Effect.die('unused'),
    find: (_, { tracker, repo }) =>
      Effect.succeed([
        { number: 3, title: '', body: '', state: 'open', labels: [], author: `${tracker?.plugin} as ${tracker?.as} for ${repo}`, url: '' },
      ]),
    events: () => Effect.succeed([]),
    base: () => Effect.succeed('main'),
  }),
};
