import { makeRunnerPlugin, Runner } from '@jannik-stacks/agi/runners';
import { Effect, Layer, Stream } from 'effect';

export default makeRunnerPlugin({
  name: 'dry-run',
  runner: () =>
    Layer.succeed(Runner, {
      open: () =>
        Effect.succeed({
          lines: ({ cmd, args }) =>
            Stream.make(`would run: ${[cmd, ...args].join(' ')}`, { code: 0, used: { peak: 0, cpu: 0 } }),
        }),
    }),
});
