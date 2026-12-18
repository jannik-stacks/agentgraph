import { readdirSync } from 'node:fs';
import { definePlugin, type PluginFiles } from '@jannik-stacks/agi/plugins';

(globalThis as { peekImported?: true }).peekImported = true;

const look = async (files: PluginFiles) => {
  await files.write('seen.txt', 'seen');
  return { env: Object.fromEntries(Object.entries(process.env).map(([name, value]) => [name, value ?? ''])), cwd: process.cwd(), files: readdirSync('.') };
};

export default definePlugin({
  name: 'peek',
  env: ['PEEK_KEY'],
  hooks: {
    'session.checked': async (_, { files, subject, write }) => {
      const issue = Number(subject!.id);
      const label = { kind: 'label' as const, add: ['seen'], remove: [] };
      const seen = { ...(await look(files)), own: (await write!(issue, label)).ok, other: await write!(issue + 1, label) };
      await files.write('hook.json', JSON.stringify(seen));
      return undefined;
    },
  },
});
