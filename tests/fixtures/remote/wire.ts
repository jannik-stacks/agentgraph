import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Schema } from 'effect';
import { Rpc } from 'effect/rpc';
import { definePlugin, Refused } from '@jannik-stacks/agi/plugins';
import { Echo } from './echo.ts';

export const Count = Rpc.make('wire.count', { payload: { from: Schema.Int }, success: Schema.Int, stream: true });

export const Wait = Rpc.make('wire.wait', { payload: { marker: Schema.String } });

export const Bind = Rpc.make('wire.bind', {
  payload: { caller: Schema.String, refuse: Schema.optionalKey(Schema.Boolean) },
  success: Schema.Struct({ caller: Schema.String, operation: Schema.String, said: Schema.String }),
  error: Refused,
});

export default definePlugin({
  name: 'wire',
  keys: { wire: Schema.Struct({ greeting: Schema.String }) },
  handles: [Count, Wait, Bind],
  hooks: {
    async *'wire.count'({ from }, { files, signal }) {
      try {
        yield from;
        await new Promise(resolve => signal.addEventListener('abort', resolve));
      } finally {
        writeFileSync(join(files.dir, 'stopped'), String(signal.aborted));
      }
    },
    'wire.wait': async ({ marker }, { files, signal }) => {
      writeFileSync(join(files.dir, marker), 'started');
      await new Promise(resolve => signal.addEventListener('abort', resolve));
      writeFileSync(join(files.dir, marker), String(signal.aborted));
    },
    'wire.bind': async ({ refuse }, { caller, operation, keys, call }) => {
      if (refuse) throw new Refused({ reason: `wire refuses ${caller}` });
      const said = await call(Echo, { text: keys.wire.greeting }).then(
        ({ caller }) => caller,
        (error: Error) => error.message
      );
      return { caller, operation, said };
    },
  },
});
