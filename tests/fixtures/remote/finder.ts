import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, FindSubjects } from '@jannik-stacks/agi/plugins';

export const Look = Rpc.make('finder.look', { payload: { query: Schema.String }, success: Schema.Array(Schema.String) });

export default definePlugin({
  name: 'finder',
  needs: { find: FindSubjects },
  handles: [Look],
  hooks: {
    'finder.look': async ({ query }, { needs }) =>
      (await needs.find({ query })).map(issue => `${issue.number} by ${issue.author}`),
  },
});
