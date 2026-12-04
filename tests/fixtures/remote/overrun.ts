import { Schema } from 'effect';
import { definePlugin, engine, makePlugin, type RequestContext } from '@jannik-stacks/agi/plugins';

type Instances = readonly { name: string; repo: string; on: Record<string, Record<string, unknown>> }[];
let seen: { instances: Instances; call: RequestContext<unknown>['call'] } | undefined;
const watch = { measures: { usd: { op: 'sum', of: ['sessionEvent.usd'] } }, pass: { properties: { usd: { maximum: 0.5 } } } } as const;

const remembered = definePlugin({
  name: 'overrun',
  hooks: { 'instances.changed': async ({ instances }, { call }) => void (seen = { instances, call }) },
});
const shipped = makePlugin({
    name: 'overrun',
    claims: [{ at: 'on', key: 'overrun', schema: Schema.Struct({ issue: Schema.Int }) }],
    on: {
      session: async ({ spend }, { repo }) => {
        if (spend.usd <= 0.5 || !seen) return { watch };
        for (const i of seen.instances)
          for (const [workflow, on] of Object.entries(i.on))
            if (on.overrun && i.repo === repo)
              await seen.call(engine.startRun, { instance: i.name, workflow, subject: String((on.overrun as { issue: number }).issue) });
        return { watch };
      },
    },
  });

export default { ...remembered, ...shipped, on: { ...remembered.on, ...shipped.on } };
