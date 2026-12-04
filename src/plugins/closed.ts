import { Schema } from 'effect';
import type { Engine, Event, Trigger, WatchInstance } from '../plugin.ts';
import { isRunDone } from '../workflow.ts';

export const closedTrigger: Trigger = { settingsSchema: Schema.NullOr(Schema.Struct({})) };

export const startClosedRuns = async (engine: Engine, i: WatchInstance, read: () => Promise<readonly Event[]>) => {
  const workflows = Object.keys(i.on).filter(w => i.on[w]!.closed !== undefined);
  if (workflows.length === 0) return;
  const { held, started }: { held: Event[]; started: string[] } = JSON.parse(
    (await i.files.read('closed.json')) ?? '{"held":[],"started":[]}'
  );
  const fresh = (await read()).filter(m => m.kind === 'closed' && !held.some(k => k.id === m.id));
  const kept: Event[] = [];
  for (const m of [...held, ...fresh].filter(m => m.trusted)) {
    const todo = workflows.filter(w => !started.includes(`${m.id} ${w}`));
    if (todo.length === 0) continue;
    const subject = String(m.issue);
    const runs = await engine.listRuns({ instance: i.name, subject });
    const work = runs
      .filter(r => !workflows.includes(r.workflow) && Date.parse(r.started) < Date.parse(m.at))
      .toSorted((a, b) => Date.parse(a.started) - Date.parse(b.started))
      .at(-1);
    if (!work) continue;
    if (runs.some(r => !isRunDone(r))) {
      kept.push(m);
      continue;
    }
    const text = `#${subject} closed. Run ${work.id} of ${work.workflow} ended ${work.status}${work.reason ? `: ${work.reason}` : ''}.`;
    for (const workflow of todo)
      await engine.startRun({ instance: i.name, workflow, subject, text }).then(
        () => started.push(`${m.id} ${workflow}`),
        (e: Error) => console.error(`closed: ${i.name}/${workflow} on #${subject}: ${e.message}`)
      );
    if (todo.some(w => !started.includes(`${m.id} ${w}`))) kept.push(m);
  }
  await i.files.write('closed.json', JSON.stringify({ held: kept, started }));
};
