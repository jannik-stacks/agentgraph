import { setTimeout as sleep } from 'node:timers/promises';
import { Schema } from 'effect';
import { Refused, RequestFailure } from '../requests.ts';
import { readOn } from '../engine.ts';
import { serving, type ServedInstance } from './served.ts';

export const makeWatchHost = () => {
  const mine = new Set<ServedInstance>();
  const listeners = new Map<
    string,
    { tell: NonNullable<ServedInstance['instancesChanged']>[string]; last: Promise<unknown> }
  >();
  const tellInstances = () =>
    Promise.all(
      [...listeners].map(([plugin, t]) => {
        const tell = (): Promise<unknown> =>
          t
            .tell({ instances: [...mine].filter(i => Object.hasOwn(i.instancesChanged ?? {}, plugin)).map(readOn) })
            .catch(async e => {
              const failure = e instanceof RequestFailure ? Schema.decodeUnknownSync(Refused)(e.failure) : e;
              if (!(failure instanceof Refused && failure.busy)) throw e;
              await sleep(1000);
              return tell();
            });
        const sent = t.last.then(tell).catch((e: Error) => {
          throw new Error(`${plugin}: instances.changed failed: ${e.message}`);
        });
        t.last = sent.catch(() => {});
        return sent;
      })
    );
  const unserve = async (one?: ServedInstance) => {
    const removed = one ? [one] : [...mine];
    for (const i of removed) mine.delete(i);
    await Promise.all(Array.from(listeners.values(), t => t.last));
    await tellInstances().catch((e: Error) => console.error(e.message));
    for (const i of removed) if (serving.get(i.name) === i) serving.delete(i.name);
  };
  return {
    serve: async (i: ServedInstance) => {
      i.initializing = true;
      serving.set(i.name, i);
      mine.add(i);
      if (i.tracker !== undefined && Object.hasOwn(i.instancesChanged ?? {}, i.tracker))
        i.unready = `plugin ${i.tracker} has not answered instances.changed`;
      for (const [plugin, tell] of Object.entries(i.instancesChanged ?? {}))
        if (!listeners.has(plugin)) listeners.set(plugin, { tell, last: Promise.resolve() });
      await tellInstances().catch(async (e: unknown) => {
        await unserve(i);
        throw e;
      });
      delete i.initializing;
      delete i.unready;
      i.poke?.();
      return () => unserve(i);
    },
    stop: () => Promise.race([unserve(), sleep(10_000)]),
  };
};
