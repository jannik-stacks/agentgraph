import { setTimeout as sleep } from 'node:timers/promises';
import { Record, Schema } from 'effect';
import { definePlugin, ReadInstances } from '@jannik-stacks/agi/plugins';

const Heartbeat = Schema.Struct({
  minutes: Schema.Number.check(Schema.isGreaterThan(0)),
  issue: Schema.Int.check(Schema.isGreaterThan(0)),
});

export default definePlugin({
  name: 'heartbeat',
  keys: { heartbeat: { at: ['on'], schema: Heartbeat } },
  needs: { readInstances: ReadInstances },
  hooks: {
    async *events(_, { needs, signal }) {
      const last = new Map<string, number>();
      const start = Date.now();
      while (!signal.aborted) {
        const now = Date.now();
        for (const { name, on } of await needs.readInstances())
          for (const [workflow, keys] of Record.toEntries(on)) {
            if (keys.heartbeat === undefined) continue;
            const { minutes, issue } = Schema.decodeUnknownSync(Heartbeat)(keys.heartbeat);
            const id = `${name}/${workflow}`;
            if (now - (last.get(id) ?? start) < minutes * 60_000) continue;
            last.set(id, now);
            const at = new Date(now).toISOString();
            const trigger = { workflow, key: 'heartbeat' };
            const event = { id: `${id}@${at}`, issue, kind: 'trigger' as const, actor: 'heartbeat', bot: true };
            yield { instance: name, event: { ...event, trusted: true, at, trigger } };
          }
        await sleep(1000, undefined, { signal }).catch(() => undefined);
      }
    },
  },
});
