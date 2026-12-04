import { Schema } from 'effect';
import type { Engine, Event, Trigger, WatchInstance } from '../plugin.ts';
import { isRunDone } from '../workflow.ts';

export const closedTrigger: Trigger = { settingsSchema: Schema.NullOr(Schema.Struct({})) };

export const startClosedRuns = async (engine: Engine, i: WatchInstance, read: () => Promise<readonly Event[]>) => {
  const workflows = Object.keys(i.on).filter(w => i.on[w]!.closed !== undefined);
  if (workflows.length === 0) return;
  const kept: Event[] = JSON.parse((await i.files.read('closed.json')) ?? '[]');
  const fresh = (await read()).filter(m => m.kind === 'closed' && !kept.some(k => k.id === m.id));
  const blocked: Event[] = [];
  for (const m of [...kept, ...fresh]) {
    const subject = String(m.issue);
    const runs = (await engine.listRuns({ subject })).toSorted((a, b) => a.started.localeCompare(b.started));
    const work = runs.findLast(r => !workflows.includes(r.workflow) && r.started < m.at);
    if (!work) continue;
    if (runs.some(r => !isRunDone(r))) {
      blocked.push(m);
      continue;
    }
    const text = `#${subject} closed. Run ${work.id} of ${work.workflow} ended ${work.status}${work.reason ? `: ${work.reason}` : ''}.`;
    for (const workflow of workflows.filter(w => !runs.some(r => r.workflow === w && r.started > m.at)))
      await engine
        .startRun({ instance: i.name, workflow, subject, text })
        .catch((e: Error) => console.error(`closed: ${i.name}/${workflow} on #${subject}: ${e.message}`));
  }
  await i.files.write('closed.json', JSON.stringify(blocked));
};
