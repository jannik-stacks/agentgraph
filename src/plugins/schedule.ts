import { setTimeout as sleep } from 'node:timers/promises';
import { Cron, Record, Schema } from 'effect';
import { PositiveInt } from '../event.ts';
import { definePlugin, engineRequests, ReadInstances } from '../plugin.ts';
import { readFileUnder, writeFileUnder } from '../read.ts';

const Schedule = Schema.Union([
  Schema.Struct({ every: Schema.String, issue: PositiveInt }),
  Schema.Struct({ cron: Schema.String, issue: PositiveInt }),
]);
type Schedule = typeof Schedule.Type;

const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const findNextSlot = (schedule: Schedule, after: number) => {
  if ('cron' in schedule) return Cron.next(Cron.parseUnsafe(schedule.cron, 'UTC'), after).getTime();
  const [, count, unit] = /^([1-9]\d*)([smhd])$/.exec(schedule.every) ?? [];
  if (!unit) throw new Error(`every: ${schedule.every} is not a count and a unit like 30m`);
  const period = Number(count) * units[unit as keyof typeof units];
  return (Math.floor(after / period) + 1) * period;
};

export default definePlugin({
  name: 'schedule',
  keys: { schedule: { at: ['on'], schema: Schedule } },
  needs: { readInstances: ReadInstances, startRun: engineRequests.startRun, listRuns: engineRequests.listRuns },
  hooks: {
    async *events(_, { needs, files, log, signal }) {
      const start = Date.now();
      const last = new Map<string, number>(
        Object.entries(JSON.parse((await readFileUnder(files.dir, 'slots.json')) ?? '{}'))
      );
      while (!signal.aborted) {
        const now = Date.now();
        let wake = now + 60_000;
        try {
          for (const { name, on } of await needs.readInstances())
            for (const [workflow, keys] of Record.toEntries(on)) {
              if (keys.schedule === undefined) continue;
              const plan = Schema.decodeUnknownSync(Schedule)(keys.schedule);
              const key = `${name}/${workflow}`;
              let [due, slot] = [undefined as number | undefined, findNextSlot(plan, last.get(key) ?? start)];
              while (slot <= now) [due, slot] = [slot, findNextSlot(plan, slot)];
              wake = Math.min(wake, slot);
              if (due === undefined) continue;
              const subject = String(plan.issue);
              const at = new Date(due).toISOString();
              try {
                if (!(await needs.listRuns({ instance: name, workflow, subject })).some(r => r.started >= at))
                  await needs.startRun({ instance: name, workflow, subject });
                last.set(key, due);
                await writeFileUnder(files.dir, 'slots.json', JSON.stringify(Object.fromEntries(last)));
              } catch (error) {
                log(`${key}: ${(error as Error).message}`);
              }
            }
        } catch (error) {
          log(`tick failed: ${String(error)}`);
        }
        await sleep(Math.max(0, wake - Date.now()), undefined, { signal }).catch(() => undefined);
      }
      yield* [];
    },
  },
});
