import { Redacted, Schema } from 'effect';
import { definePlugin } from '@jannik-stacks/agi/plugins';
import { readTrackerKey } from '../../../src/plugins/outcomes.ts';

export default definePlugin({
  name: 'tooled',
  env: ['TOOLED_KEY'],
  tools: {
    image: {
      description: 'Read an image',
      input: Schema.Struct({ query: Schema.String }),
      run: async ({ query }, { readFile }) => {
        const file = await readFile!(query);
        return { type: file.type, bytes: [...file.bytes] };
      },
    },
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
    keyed: {
      description: 'Read the tracker key of the run',
      input: Schema.Struct({}),
      run: async (_, { run, claim }) => readTrackerKey('tooled', run, claim),
    },
    bound: {
      description: 'Name the attempt and session of the call',
      input: Schema.Struct({}),
      run: async (_, { run, session }) => `${run.attempt} ${session}`,
    },
    stored: {
      description: 'Keep a note and read it back with the repo and key',
      input: Schema.Struct({}),
      run: async (_, { files, repo, env }) => {
        await files.write('note.txt', 'kept');
        return [await files.read('note.txt'), repo, env.TOOLED_KEY && Redacted.value(env.TOOLED_KEY)];
      },
    },
  },
});
