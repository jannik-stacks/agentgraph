import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin } from '@jannik-stacks/agi/plugins';

export const Say = Rpc.make('greet.say', { success: Schema.Struct({ greeting: Schema.String, pid: Schema.Int }) });

export default definePlugin({
  name: 'greet',
  keys: { greet: Schema.Struct({ greeting: Schema.String }) },
  handles: [Say],
  hooks: { 'greet.say': async (_, { keys }) => ({ greeting: keys.greet.greeting, pid: process.pid }) },
});
