import { definePlugin, FindSubjects, makePlugin, tool } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';

export default makePlugin({
  name: 'issues',
  needs: definePlugin({ name: 'issues', needs: { find: FindSubjects } }).needs,
  tools: {
    issues: tool({
      description: 'Search issues in this repository by keywords',
      inputSchema: Schema.Struct({ query: Schema.String }),
      execute: async ({ query }, ctx) => ctx.need('subjects.find', { query, limit: 10 }),
    }),
  },
});
