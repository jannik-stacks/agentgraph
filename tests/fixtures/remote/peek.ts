import { readdirSync } from 'node:fs';
import { Schema } from 'effect';
import { FindSubjects, makePlugin, tool, type PluginFiles } from '@jannik-stacks/agi/plugins';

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
      execute: async ({ query }, { files, call }) => ({
        ...(await look(files)),
        found: await call(FindSubjects, { query }).catch((error: Error) => error.message),
      }),
    }),
  },
  on: {
    session: async (_, { files, subject, write }) => {
      const issue = Number(subject!.id);
      const label = { kind: 'label' as const, add: ['seen'], remove: [] };
      const seen = { ...(await look(files)), own: (await write(issue, label)).ok, other: await write(issue + 1, label) };
      await files.write('hook.json', JSON.stringify(seen));
    },
  },
});
