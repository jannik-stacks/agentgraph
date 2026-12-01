import { setTimeout as sleep } from 'node:timers/promises';
import { Record, Schema } from 'effect';
import { definePlugin, PositiveInt, ReadInstances } from '@jannik-stacks/agi/plugins';

const Heartbeat = Schema.Struct({ minutes: Schema.Number.check(Schema.isGreaterThan(0)), issue: PositiveInt });

export default definePlugin({
  name: 'heartbeat',
  keys: { heartbeat: { at: ['on'], schema: Heartbeat } },
  needs: { readInstances: ReadInstances },
  hooks: {
    async *events(_, { needs, signal }) {
      const start = Date.now();
      const last = new Map<string, number>();
      while (!signal.aborted) {
        let wake = Date.now() + 60_000;
        for (const { name, on } of await needs.readInstances())
          for (const [workflow, keys] of Record.toEntries(on)) {
            if (keys.heartbeat === undefined) continue;
            const { minutes, issue } = Schema.decodeUnknownSync(Heartbeat)(keys.heartbeat);
            const id = `${name}/${workflow}`;
            const period = minutes * 60_000;
            const from = last.get(id) ?? start;
            const due = from + Math.floor((Date.now() - from) / period) * period;
            wake = Math.min(wake, due + period);
            if (due === from) continue;
            last.set(id, due);
            const at = new Date(due).toISOString();
            const trigger = { workflow, key: 'heartbeat' };
            const event = { id: `${id}@${at}`, issue, kind: 'trigger' as const, actor: 'heartbeat', bot: true };
            yield { instance: name, event: { ...event, trusted: true, at, trigger } };
          }
        await sleep(Math.max(0, wake - Date.now()), undefined, { signal }).catch(() => undefined);
      }
    },
  },
});
