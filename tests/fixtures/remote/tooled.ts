import { Schema } from 'effect';
import { definePlugin } from '@jannik-stacks/agi/plugins';

export default definePlugin({
  name: 'tooled',
  tools: {
    shout: {
      description: 'Shout the text',
      input: Schema.Struct({ text: Schema.String }),
      run: async ({ text }, { run }) => `${text.toUpperCase()} in ${run.id}`,
    },
    where: {
      description: 'Name the subject of the run',
      input: Schema.Struct({}),
      run: async (_, { run, subject }) => `${run.instance} ${run.id} on #${subject?.id}`,
    },
  },
});
