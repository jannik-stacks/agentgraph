import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, FindSubjects } from '@jannik-stacks/agi/plugins';

export const Look = Rpc.make('finder.look', { payload: { query: Schema.String }, success: Schema.Array(Schema.String) });

export default definePlugin({
  name: 'finder',
  handles: [Look],
  hooks: {
    'finder.look': async ({ query }, { call }) =>
      (await call(FindSubjects, { query })).map(issue => `${issue.number} by ${issue.author}`),
  },
});
