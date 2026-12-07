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
  const tellLogged = () => tellInstances().catch((e: Error) => console.error(e.message));
  const unserve = (i: ServedInstance) => (serving.get(i.name) === i && serving.delete(i.name), mine.delete(i));
  return {
    serve: async (i: ServedInstance) => {
      serving.set(i.name, i);
      mine.add(i);
      if (Object.hasOwn(i.instancesChanged ?? {}, i.tracker))
        i.unready = `plugin ${i.tracker} has not answered instances.changed`;
      for (const [plugin, tell] of Object.entries(i.instancesChanged ?? {}))
        if (!listeners.has(plugin)) listeners.set(plugin, { tell, last: Promise.resolve() });
      await tellInstances().catch(async (e: unknown) => {
        unserve(i);
        await tellLogged();
        throw e;
      });
      delete i.unready;
      return () => (unserve(i), tellLogged());
    },
    stop: () => {
      for (const i of mine) unserve(i);
      return Promise.race([tellLogged(), sleep(10_000)]);
    },
  };
};
