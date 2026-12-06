import { setTimeout as sleep } from 'node:timers/promises';
import type { ServedInstance } from '../src/run/served.ts';
import type { makeWatchHost } from '../src/run/watch.ts';
import type { RunRecord } from '../src/record.ts';

export const runServed = async (
  watching: ReturnType<typeof makeWatchHost>,
  served: ServedInstance,
  drive: () => Promise<RunRecord[] | undefined>
) => {
  const flying = new Set<Promise<unknown>>();
  let commanded = false;
  let due: number | undefined;
  const take = served.drive;
  served.drive = instruction => {
    commanded = true;
    const sent = take(instruction);
    const land = () => flying.delete(sent);
    flying.add(sent);
    sent.then(land, land);
    return sent;
  };
  served.instancesChanged = Object.fromEntries(
    Object.entries(served.instancesChanged ?? {}).map(([plugin, tell]) => [
      plugin,
      async more => {
        const result = (await tell(more)) as { due?: number } | undefined;
        if (result?.due !== undefined) due = Math.min(due ?? Infinity, result.due);
        return result;
      },
    ])
  );
  const stop = async () => {
    await watching.stop();
    await Promise.allSettled(flying);
  };
  const driven: RunRecord[][] = [];
  try {
    await watching.serve(served);
    for (;;) {
      commanded = false;
      const runs = await drive();
      if (!runs) return undefined;
      driven.push(runs);
      await stop();
      while (!commanded) {
        due = undefined;
        await watching.serve(served);
        await stop();
        if (!commanded && due === undefined) return [...new Map(driven.flat().map(r => [r.id, r])).values()];
        if (!commanded) await sleep(Math.max(0, due! - Date.now()));
      }
      await watching.serve(served);
    }
  } finally {
    await watching.stop();
  }
};

export const startServed = async (
  watching: ReturnType<typeof makeWatchHost>,
  served: ServedInstance,
  start: () => Promise<RunRecord[]>
) => {
  let started: Promise<RunRecord[]> | undefined;
  const startOnce = () => (started ??= start());
  const take = served.drive;
  served.drive = async instruction => {
    await startOnce().catch(() => {});
    return take(instruction);
  };
  const unserve = await watching.serve(served);
  try {
    return await startOnce();
  } finally {
    await unserve();
  }
};
