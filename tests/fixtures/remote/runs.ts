import { Schema } from 'effect';
import { randomUUID } from 'node:crypto';
import { Rpc } from 'effect/rpc';
import { definePlugin, RunCommand } from '@jannik-stacks/agi/plugins';

export const Go = Rpc.make('commands.go', { success: Schema.String });

const command = {
  argv: ['true'] as const,
  workspace: { work: 'w' },
  profile: { network: 'none' as const },
  env: {},
  credentials: {},
  timeoutMs: 1000,
};

export default definePlugin({
  name: 'runs',
  handles: [Go],
  hooks: {
    'commands.go': async (_, { call }) => {
      try {
        for await (const _ of await call(RunCommand, { ...command, session: randomUUID() }));
        return 'ran';
      } catch (error) {
        return (error as Error).message;
      }
    },
  },
});
