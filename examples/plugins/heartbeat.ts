import { Record, Schema } from 'effect';
import { definePlugin, engine, PositiveInt, repeatPass } from '@jannik-stacks/agi/plugins';

const Heartbeat = Schema.Struct({ minutes: Schema.Number.check(Schema.isGreaterThan(0)), issue: PositiveInt });

const last = new Map<string, number>();
const failed = new Map<string, number>();

export default definePlugin({
  name: 'heartbeat',
  keys: { heartbeat: { at: ['on'], schema: Heartbeat } },
  hooks: {
    'instances.changed': ({ instances }, { call, files, log }) =>
      repeatPass(files.dir, instances.length > 0, async () => {
        let wake = Date.now() + 60_000;
        for (const { name, on } of instances)
          for (const [workflow, keys] of Record.toEntries(on)) {
            if (keys.heartbeat === undefined) continue;
            const { minutes, issue } = Schema.decodeUnknownSync(Heartbeat)(keys.heartbeat);
            const id = `${name}/${workflow}`;
            const period = minutes * 60_000;
            const from = last.get(id) ?? Date.now();
            const due = from + Math.floor((Date.now() - from) / period) * period;
            wake = Math.min(wake, due + period);
            if (due === from) {
              last.set(id, due);
              continue;
            }
            const beat = failed.get(id) ?? due;
            await call(engine.startRun, { instance: name, workflow, subject: String(issue), key: `${id}/${beat}` })
              .then(() => (last.set(id, due), failed.delete(id)))
              .catch((error: Error) => (failed.set(id, beat), log(`${id}: ${error.message}`)));
          }
        return wake - Date.now();
      }),
  },
});
