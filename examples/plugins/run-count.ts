import { definePlugin, ListRunRecords, PageData } from '@jannik-stacks/agi/plugins';

export default definePlugin({
  name: 'run-count',
  page: {
    title: 'Run count',
    schema: PageData,
    read: async ({ call }) => {
      const counts = Object.entries(Object.groupBy(await call(ListRunRecords, {}), run => run.status));
      const text = counts.map(([status, runs]) => `${status}: ${runs!.length}`).join('\n');
      return { views: [{ view: 'text' as const, text: text || 'No runs yet.' }] };
    },
  },
});
