import { readdirSync } from 'node:fs';
import { Schema } from 'effect';
import { makePlugin, tool, type PluginFiles } from '@jannik-stacks/agi/plugins';

(globalThis as { peekImported?: true }).peekImported = true;

const look = async (files: PluginFiles) => {
  await files.write('seen.txt', 'seen');
  return { env: Object.fromEntries(Object.entries(process.env).map(([name, value]) => [name, value ?? ''])), cwd: process.cwd(), files: readdirSync('.') };
};

export default makePlugin({
  name: 'peek',
  env: ['PEEK_KEY'],
  tools: {
    peek: tool({
      description: 'Shows what the tool sees.',
      inputSchema: Schema.Struct({ query: Schema.String }),
      execute: async ({ query }, { files, tracker }) => ({
        ...(await look(files)),
        found: (await tracker.searchIssues(query)).map(issue => issue.number),
      }),
    }),
  },
  on: {
    status: async (_, { files, subject, write }) => {
      const issue = Number(subject!.id);
      const label = { kind: 'label' as const, add: ['seen'], remove: [] };
      const seen = { ...(await look(files)), own: (await write(issue, label)).ok, other: await write(issue + 1, label) };
      return { meta: structuredClone(seen) };
    },
  },
});
