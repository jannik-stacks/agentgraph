import { definePlugin } from '@jannik-stacks/agi/plugins';
import { Effect, Stream } from 'effect';

export default definePlugin({
  name: 'dry-run',
  runner: () =>
    Effect.succeed( {
      open: () =>
        Effect.succeed({
          lines: ({ cmd, args }) =>
            Stream.make(`would run: ${[cmd, ...args].join(' ')}`, { code: 0, used: { peak: 0, cpu: 0 } }),
        }),
    }),
});
