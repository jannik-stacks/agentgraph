import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin } from '@jannik-stacks/agi/plugins';

export const Pid = Rpc.make('crash.pid', { success: Schema.Int });
export const Exit = Rpc.make('crash.exit');
export const Cwd = Rpc.make('crash.cwd', { success: Schema.String });

export default definePlugin({
  name: 'crash',
  handles: [Pid, Exit, Cwd],
  hooks: {
    'crash.pid': async () => process.pid,
    'crash.exit': async () => process.exit(1),
    'crash.cwd': async () => process.cwd(),
  },
});
