import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin } from '@jannik-stacks/agi/plugins';
import { Count } from './wire.ts';

export const First = Rpc.make('relay.first', { payload: { from: Schema.Int }, success: Schema.Array(Schema.Int) });

export default definePlugin({
  name: 'relay',
  needs: { count: Count },
  handles: [First],
  hooks: {
    'relay.first': async ({ from }, { needs }) => {
      const taken: number[] = [];
      for await (const item of await needs.count({ from })) {
        taken.push(item);
        break;
      }
      return taken;
    },
  },
});
