import { registerHooks } from 'node:module';
import { Schema } from 'effect';
import { tool } from '@jannik-stacks/agi/plugins';

let now = Date.parse('2026-01-01T00:00:00.000Z');
const timers = new Set<{ at: number; run: () => unknown }>();
Date.now = () => now;
(globalThis as { fakeSleep?: unknown }).fakeSleep = (ms: number, value: unknown, options?: { signal?: AbortSignal }) =>
  new Promise((resolve, reject) => {
    const timer = { at: now + ms, run: () => resolve(value) };
    timers.add(timer);
    options?.signal?.addEventListener('abort', () => (timers.delete(timer), reject(options.signal!.reason)), {
      once: true,
    });
  });
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    specifier === 'node:timers/promises' && context.parentURL?.endsWith('/plugins/schedule.ts')
      ? { url: 'fake:timers', shortCircuit: true }
      : nextResolve(specifier, context),
  load: (url, context, nextLoad) =>
    url === 'fake:timers'
      ? { format: 'module', source: 'export const setTimeout = globalThis.fakeSleep;', shortCircuit: true }
      : nextLoad(url, context),
});
const { default: schedule } = await import('../../../src/plugins/schedule.ts');

const settle = async () => {
  while (!timers.size) await new Promise(resolve => setImmediate(resolve));
};

const advance = async (ms: number) => {
  const end = now + ms;
  await settle();
  for (let next = [...timers].toSorted((a, b) => a.at - b.at)[0]; next && next.at <= end; ) {
    timers.delete(next);
    now = next.at;
    next.run();
    await settle();
    next = [...timers].toSorted((a, b) => a.at - b.at)[0];
  }
  now = end;
  return new Date(now).toISOString();
};

export default () => ({
  ...schedule,
  tools: {
    advance: tool({
      description: 'Moves the fake clock forward.',
      inputSchema: Schema.Struct({ minutes: Schema.Number }),
      execute: ({ minutes }) => advance(minutes * 60_000),
    }),
  },
});
