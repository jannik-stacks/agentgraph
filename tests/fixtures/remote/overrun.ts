import { Schema } from 'effect';
import { makePlugin, type WatchContext } from '@jannik-stacks/agi/plugins';

let watching: Pick<WatchContext, 'readInstances' | 'deliver'> | undefined;
const watch = { measures: { usd: { op: 'sum', of: ['sessionEvent.usd'] } }, pass: { properties: { usd: { maximum: 0.5 } } } } as const;

export default makePlugin({
  name: 'overrun',
  claims: [{ at: 'on', key: 'overrun', schema: Schema.Struct({ issue: Schema.Int }) }],
  watch: async context => ((watching = context), async () => void (watching = undefined)),
  on: {
    session: async ({ run, spend }, { repo }) => {
      if (spend.usd <= 0.5) return { watch };
      const at = new Date().toISOString();
      for (const i of (await watching?.readInstances()) ?? []) {
        const starts = Object.entries(i.on).flatMap(([workflow, on]) => (on.overrun ? [{ workflow, on: on.overrun as { issue: number } }] : []));
        const events = starts.map(({ workflow, on }) => ({ id: `${run.id}-overrun`, issue: on.issue, kind: 'trigger' as const, actor: 'overrun', bot: true, trusted: true, at, trigger: { workflow, key: 'overrun' } }));
        if (i.repo === repo) await watching!.deliver({ instance: i.name, events });
      }
      return { watch };
    },
  },
});
