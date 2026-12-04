import { Schema } from 'effect';
import { engine, type Event, type RequestContext, type Trigger, type WatchInstance } from '../plugin.ts';
import { isRunDone } from '../workflow.ts';

export const closedTrigger: Trigger = { settingsSchema: Schema.NullOr(Schema.Struct({})) };

export const startClosedRuns = async (
  call: RequestContext<unknown>['call'],
  i: WatchInstance,
  { since, read, self }: { since: string; read: () => Promise<readonly Event[]>; self: () => Promise<string> }
) => {
  const workflows = Object.keys(i.on).filter(w => i.on[w]!.closed !== undefined);
  if (workflows.length === 0) return;
  const isCloseOnly = (w: string) => Object.keys(i.on[w] ?? {}).join() === 'closed';
  const closes: Record<string, { close: Event; done: string[] }> = JSON.parse(
    (await i.files.read('closed.json')) ?? '{}'
  );
  const own = await self();
  for (const m of await read())
    if (m.kind === 'closed' && (m.trusted || m.actor === own)) closes[m.id] ??= { close: m, done: [] };
  const save = () => i.files.write('closed.json', JSON.stringify(closes));
  for (const [id, { close: m, done }] of Object.entries(closes)) {
    const todo = workflows.filter(w => !done.includes(w));
    if (todo.length === 0) {
      if (Date.parse(m.at) < Date.parse(since)) delete closes[id];
      continue;
    }
    const subject = String(m.issue);
    const runs = await call(engine.listRuns, { instance: i.name, subject });
    const work = runs.reduce<(typeof runs)[number] | undefined>(
      (a, r) =>
        !isCloseOnly(r.workflow) &&
        Date.parse(r.started) < Date.parse(m.at) &&
        (!a || Date.parse(r.started) > Date.parse(a.started))
          ? r
          : a,
      undefined
    );
    if (!work) {
      delete closes[id];
      continue;
    }
    if (runs.some(r => !isRunDone(r))) continue;
    const text = `#${subject} closed. Run ${work.id} of ${work.workflow} ended ${work.status}${work.reason ? `: ${work.reason}` : ''}.`;
    for (const workflow of todo)
      await call(engine.startRun, { instance: i.name, workflow, subject, text }).then(
        () => {
          done.push(workflow);
          return save();
        },
        (e: Error) => console.error(`closed: ${i.name}/${workflow} on #${subject}: ${e.message}`)
      );
  }
  await save();
};
