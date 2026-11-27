import { Cron, Schema } from 'effect';
import { PositiveInt } from '../event.ts';
import { makePlugin } from '../plugin.ts';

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

const schedule = () =>
  makePlugin({
    name: 'schedule',
    claims: [{ at: 'on', key: 'schedule', schema: Schedule }],
    watch: async ({ readInstances, deliver, log }) => {
      const start = Date.now();
      const last = new Map<string, number>();
      const tick = async () => {
        const now = Date.now();
        let wake = now + 60_000;
        for (const i of await readInstances())
          for (const [workflow, { schedule: plan }] of Object.entries(i.on) as [string, { schedule?: Schedule }][]) {
            if (!plan) continue;
            const key = `${i.name}/${workflow}`;
            let [due, slot] = [undefined as number | undefined, findNextSlot(plan, last.get(key) ?? start)];
            while (slot <= now) [due, slot] = [slot, findNextSlot(plan, slot)];
            wake = Math.min(wake, slot);
            if (due === undefined) continue;
            last.set(key, due);
            const at = new Date(due).toISOString();
            const trigger = { plugin: 'schedule', workflow, key: 'schedule' };
            const event = { id: `${key}@${at}`, issue: plan.issue, kind: 'trigger' as const, actor: 'schedule' };
            await deliver({ instance: i.name, events: [{ ...event, bot: true, trusted: true, at, trigger }] });
          }
        return wake;
      };
      let timer: NodeJS.Timeout | undefined;
      let stopped = false;
      const loop = (): Promise<void> =>
        tick()
          .catch((e: Error) => (log(`tick failed: ${e.message}`), Date.now() + 60_000))
          .then(wake => void (stopped || (timer = setTimeout(loop, Math.max(0, wake - Date.now())))));
      await loop();
      return async () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
  });

export default schedule;
