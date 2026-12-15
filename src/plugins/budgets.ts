import { Schema } from 'effect';
import { definePlugin, engine, type RequestHost } from '../plugin.ts';
import { repeatPass } from './poll.ts';
import { syncBudget } from './budgets/state.ts';

const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Settings = Schema.Struct({
  instances: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)),
      Schema.Struct({ dailyUsd: Amount, weeklyUsd: Amount, timezone: Schema.optionalKey(Schema.Literal('UTC')) })
    )
  ),
});

const registerInstance = async (
  name: string,
  settings: NonNullable<typeof Settings.Type.instances>[string],
  context: Pick<RequestHost, 'call' | 'files'>
) => {
  await context.call(engine.setWatch, {
    instance: name,
    key: 'daily',
    when: {
      measure: { op: 'published', plugin: 'budgets', key: 'dailyUsd' },
      comparison: 'atLeast',
      value: settings.dailyUsd,
    },
    action: { kind: 'command', command: 'session.wait', why: 'Daily budget reached' },
  });
  await context.call(engine.setWatch, {
    instance: name,
    key: 'weekly',
    when: {
      measure: { op: 'published', plugin: 'budgets', key: 'weeklyUsd' },
      comparison: 'atLeast',
      value: settings.weeklyUsd,
    },
    action: { kind: 'command', command: 'session.wait', why: 'Weekly budget reached' },
  });
};

export default definePlugin({
  name: 'budgets',
  keys: { budgets: Settings },
  hooks: {
    'instances.changed': async ({ instances }, context) => {
      const configured = context.keys.budgets?.instances ?? {};
      const selected = instances.filter(instance => Object.hasOwn(configured, instance.name));
      for (const { name } of instances.filter(instance => !Object.hasOwn(configured, instance.name))) {
        const watches = await context.call(engine.listWatches, { instance: name });
        for (const { key, revision } of watches.filter(watch => watch.key === 'daily' || watch.key === 'weekly')) {
          const removed = await context.call(engine.removeWatch, { instance: name, key, revision });
          if (!removed.removed) throw new Error(`budget gate ${name}/${key} changed during removal`);
        }
      }
      for (const { name } of selected) {
        const settings = configured[name];
        if (settings) await registerInstance(name, settings, context);
      }
      let ready = false;
      return repeatPass(context.files.dir, selected.length > 0, async () => {
        try {
          let failure: unknown;
          for (const { name } of selected) {
            const settings = configured[name];
            if (!settings) continue;
            await syncBudget(
              context.files.dir,
              name,
              new Date(),
              after => context.call(engine.readUsage, { instance: name, after }),
              (key, value, through) =>
                context.call(engine.setMeasure, { instance: name, key, value, through, validForMs: 30_000 }),
              settings.timezone
            ).catch(error => void (failure ??= error));
          }
          if (failure) throw failure;
          ready = true;
        } catch (error) {
          if (!ready) throw error;
          context.log('budget refresh failed; retrying');
        }
        return 1_000;
      });
    },
  },
});
