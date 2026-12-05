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
  },
});
