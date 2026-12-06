import { Schema } from 'effect';
import { definePlugin, engine, type RequestContext } from '@jannik-stacks/agi/plugins';

type Instances = readonly { name: string; repo: string; on: Record<string, Record<string, unknown>> }[];
let seen: { instances: Instances; call: RequestContext<unknown>['call'] } | undefined;
const watch = { measures: { usd: { op: 'sum', of: ['sessionEvent.usd'] } }, pass: { properties: { usd: { maximum: 0.5 } } } } as const;

export default definePlugin({
  name: 'overrun',
  keys: { overrun: { at: ['on'], schema: Schema.Struct({ issue: Schema.Int }) } },
  hooks: {
    'instances.changed': async ({ instances }, { call }) => void (seen = { instances, call }),
    'session.checked': async ({ spend, run }) => {
      if (spend.usd <= 0.5 || !seen) return { watch };
      const repo = seen.instances.find(i => i.name === run.instance)?.repo;
      if (!repo) throw new Error(`unknown instance ${run.instance}`);
      for (const i of seen.instances)
        for (const [workflow, on] of Object.entries(i.on))
          if (on.overrun && i.repo === repo)
            await seen.call(engine.startRun, { instance: i.name, workflow, subject: String((on.overrun as { issue: number }).issue) });
      return { watch };
    },
  },
});
