import { join } from 'node:path';
import { Schema } from 'effect';
import { engine, type Event, Refused, type RequestContext } from '../plugin.ts';
import { isRunDone } from '../workflow.ts';
import { takeEachOnce } from './poll.ts';

export const closedTrigger = { at: ['on'] as const, schema: Schema.NullOr(Schema.Struct({})) };

/**
 * Starts each workflow with `closed` in its `on` map once per close by a trusted user or by `self`, after the runs
 * on the issue ended, when a run of another workflow started on the issue before the close. State is in `dir/closed`.
 */
export const startOnClose = async (
  call: RequestContext<unknown>['call'],
  { name, on, tracker }: { name: string; on: Record<string, Record<string, unknown>>; tracker?: { plugin: string } },
  events: readonly Event[],
  { dir, since, self }: { dir: string; since: string; self: () => Promise<string> }
) => {
  const workflows = Object.keys(on).filter(w => on[w]!.closed !== undefined);
  if (workflows.length === 0 || !tracker) return;
  const isCloseOnly = (w: string) => Object.keys(on[w] ?? {}).join() === 'closed';
  const own = await self();
  const closes = events
    .filter(m => m.kind === 'closed' && (m.trusted || m.actor === own))
    .flatMap(close => workflows.map(workflow => ({ at: close.at, close, workflow })));
  await takeEachOnce(join(dir, 'closed'), closes, {
    since,
    key: c => `${c.close.id}/${c.workflow}`,
    take: async ({ close: m, workflow }, tried) => {
      const subject = String(m.issue);
      const runs = (await call(engine.listRuns, { instance: name, subject })).filter(
        run => run.subject?.plugin === tracker.plugin
      );
      const started = tried && runs.find(r => r.workflow === workflow && Date.parse(r.started) >= Date.parse(tried));
      if (started) return started.id;
      const work = runs.reduce<(typeof runs)[number] | undefined>(
        (a, r) =>
          !isCloseOnly(r.workflow) &&
          Date.parse(r.started) < Date.parse(m.at) &&
          (!a || Date.parse(r.started) > Date.parse(a.started))
            ? r
            : a,
        undefined
      );
      if (!work) return true;
      if (runs.some(r => !isRunDone(r))) return false;
      const text = `#${subject} closed. Run ${work.id} of ${work.workflow} ended ${work.status}${work.reason ? `: ${work.reason}` : ''}.`;
      return call(engine.startRun, { instance: name, workflow, subject, text, key: `${m.id}/${workflow}` }).then(
        r => r.id,
        (e: unknown) => {
          if (!(e instanceof Refused)) throw e;
          console.error(`closed: ${name}/${workflow} on #${subject}: ${e.reason}`);
          return false;
        }
      );
    },
  });
};
