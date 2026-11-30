import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, Refused } from '@jannik-stacks/agi/plugins';

export const Echo = Rpc.make('echo.say', {
  payload: { text: Schema.String },
  success: Schema.Struct({ text: Schema.String, caller: Schema.String, dir: Schema.String, key: Schema.String }),
  error: Refused,
});

export const Fail = Rpc.make('echo.fail', { payload: { text: Schema.String }, error: Schema.String });

export default definePlugin({
  name: 'echo',
  keys: { echo: Schema.Struct({ key: Schema.String }) },
  handles: [Echo, Fail],
  hooks: {
    'echo.fail': async ({ text }) => {
      throw text;
    },
    'echo.say': async ({ text }, { caller, files, keys }) => {
      if (text === 'refuse') throw new Refused({ reason: `echo refuses ${caller}` });
      return { text, caller, dir: files.dir, key: keys.echo.key };
    },
  },
});
