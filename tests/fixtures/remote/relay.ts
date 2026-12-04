import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin } from '@jannik-stacks/agi/plugins';
import { Count } from './wire.ts';

export const First = Rpc.make('relay.first', { payload: { from: Schema.Int }, success: Schema.Array(Schema.Int) });

export default definePlugin({
  name: 'relay',
  handles: [First],
  hooks: {
    'relay.first': async ({ from }, { call }) => {
      const taken: number[] = [];
      for await (const item of await call(Count, { from })) {
        taken.push(item);
        break;
      }
      return taken;
    },
  },
});
