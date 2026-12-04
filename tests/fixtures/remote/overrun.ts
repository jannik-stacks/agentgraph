import { Schema } from 'effect';
import { engine, makePlugin, type WatchContext } from '@jannik-stacks/agi/plugins';

let watching: Pick<WatchContext, 'readInstances' | 'call'> | undefined;
const watch = { measures: { usd: { op: 'sum', of: ['sessionEvent.usd'] } }, pass: { properties: { usd: { maximum: 0.5 } } } } as const;

export default makePlugin({
  name: 'overrun',
  claims: [{ at: 'on', key: 'overrun', schema: Schema.Struct({ issue: Schema.Int }) }],
  watch: async context => ((watching = context), async () => void (watching = undefined)),
  on: {
    session: async ({ spend }, { repo }) => {
      if (spend.usd <= 0.5) return { watch };
      for (const i of (await watching?.readInstances()) ?? [])
        for (const [workflow, on] of Object.entries(i.on))
          if (on.overrun && i.repo === repo)
            await watching!.call(engine.startRun, { instance: i.name, workflow, subject: String((on.overrun as { issue: number }).issue) });
      return { watch };
    },
  },
});
