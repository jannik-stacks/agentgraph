import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin } from '@jannik-stacks/agi/plugins';

export const PairPid = Rpc.make('pair.pid', { success: Schema.Int });
export const Fail = Rpc.make('pair.fail');

export default definePlugin({
  name: 'pair',
  handles: [PairPid, Fail],
  hooks: {
    'pair.pid': async () => process.pid,
    'pair.fail': async () => {
      throw new Error('pair fails');
    },
  },
});
