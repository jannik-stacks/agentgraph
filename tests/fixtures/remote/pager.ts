import { Schema } from 'effect';
import { makePlugin } from '@jannik-stacks/agi/plugins';

const Text = Schema.Struct({ view: Schema.Literal('text'), text: Schema.String });

export default makePlugin({
  name: 'pager',
  page: {
    title: 'Pager',
    watch: ['notes'],
    schema: Schema.Struct({ views: Schema.Array(Text) }),
    read: async ({ readRuns, readRun, readEvents, files }) => {
      const [run] = await readRuns();
      const { trace } = await readRun(run!.id);
      const events = await readEvents('2026-01-01T00:00:00Z');
      return { views: [{ view: 'text' as const, text: [run!.id, trace.length, events.length, files.dir].join(' ') }] };
    },
  },
});
