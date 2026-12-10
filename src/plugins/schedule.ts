import { Cron, Record, Schema } from 'effect';
import { PositiveInt } from '../event.ts';
import { definePlugin, engine } from '../plugin.ts';
import { repeatPass } from './poll.ts';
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
  hooks: {
    'instances.changed': ({ instances }, { call, files, log }) =>
      repeatPass(files.dir, instances.length > 0, async () => {
        const now = Date.now();
        let wake = now + 60_000;
        const last = new Map<string, number>(
          Object.entries(JSON.parse((await readFileUnder(files.dir, 'slots.json')) ?? '{}'))
        );
        for (const { name, on, tracker } of instances)
          for (const [workflow, keys] of Record.toEntries(on)) {
            if (keys.schedule === undefined) continue;
            const key = `${name}/${workflow}`;
            try {
              const plan = Schema.decodeUnknownSync(Schedule)(keys.schedule);
              if (!last.has(key)) last.set(key, now);
              let [due, slot] = [undefined as number | undefined, findNextSlot(plan, last.get(key)!)];
              while (slot <= now) [due, slot] = [slot, findNextSlot(plan, slot)];
              wake = Math.min(wake, slot);
              if (due === undefined) continue;
              if (!tracker) throw new Error(`schedule requires a subject owner`);
              const subject = String(plan.issue);
              const at = new Date(due).toISOString();
              if (
                !(
                  await call(engine.listRuns, {
                    instance: name,
                    workflow,
                    subject: { plugin: tracker.plugin, id: subject },
                  })
                ).some(r => r.started >= at)
              )
                await call(engine.startRun, { instance: name, workflow, subject, key: `${key}/${at}` });
              last.set(key, due);
            } catch (error) {
              log(`${key}: ${(error as Error).message}`);
            }
          }
        await writeFileUnder(files.dir, 'slots.json', JSON.stringify(Object.fromEntries(last)));
        return wake - Date.now();
      }),
  },
});
