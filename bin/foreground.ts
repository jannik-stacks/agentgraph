import type { makeWatchHost, ServedInstance } from '../src/run/watch.ts';

export const runServed = async <A>(
  watching: ReturnType<typeof makeWatchHost>,
  makeServed: (commanded: () => void) => ServedInstance,
  drive: () => Promise<A>
) => {
  let commanded = false;
  const served = makeServed(() => (commanded = true));
  const driven: A[] = [];
  try {
    await watching.serve(served);
    do {
      commanded = false;
      driven.push(await drive());
      await watching.stop();
      await watching.serve(served);
    } while (commanded);
  } finally {
    await watching.stop();
  }
  return driven;
};
