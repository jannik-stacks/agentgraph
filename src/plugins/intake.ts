import { waitForLock } from '../owner.ts';
import type { Event, PluginIntake, WatchInstance } from '../plugin.ts';

const lookbackMs = 300_000;
const cursorPath = 'intake/cursor';
const handledPath = 'intake/handled.jsonl';

type Handled = { key: string; at: string };

const formatKey = (m: Event) => `${m.issue}:${m.kind}:${m.id}`;

export const runInstanceIntake = async (i: WatchInstance, take: (m: Event) => Promise<boolean>) => {
  const release = await waitForLock('intake', i.files.dir);
  try {
    const start = Date.now();
    const cursor = Date.parse((await i.files.read(cursorPath))?.trim() || new Date(start - lookbackMs).toISOString());
    const since = new Date(cursor - lookbackMs).toISOString();
    const handled: Handled[] = ((await i.files.read(handledPath)) ?? '')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    const keys = new Set(handled.map(h => h.key));
    for (const m of await i.readEvents(since)) {
      if (keys.has(formatKey(m)) || !(await take(m))) continue;
      keys.add(formatKey(m));
      handled.push({ key: formatKey(m), at: m.at });
      await i.files.write(handledPath, handled.map(h => `${JSON.stringify(h)}\n`).join(''));
    }
    const kept = handled.filter(h => h.at >= since);
    if (kept.length < handled.length)
      await i.files.write(handledPath, kept.map(h => `${JSON.stringify(h)}\n`).join(''));
    await i.files.write(cursorPath, new Date(start).toISOString());
  } finally {
    await release();
  }
};

export const runIntake: PluginIntake = async ({ instances }) => {
  for (const i of instances) await runInstanceIntake(i, async () => false);
};
