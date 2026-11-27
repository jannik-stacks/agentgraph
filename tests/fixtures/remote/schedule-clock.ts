import { Schema } from 'effect';
import { tool } from '@jannik-stacks/agi/plugins';
import schedule from '../../../src/plugins/schedule.ts';

let now = Date.parse('2026-01-01T00:00:00.000Z');
const timers = new Set<{ at: number; run: () => unknown }>();
Date.now = () => now;
globalThis.setTimeout = ((run: () => unknown, ms = 0) => {
  const timer = { at: now + ms, run };
  timers.add(timer);
  return timer;
}) as never;
globalThis.clearTimeout = (timer => void timers.delete(timer as never)) as typeof clearTimeout;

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
  ...schedule(),
  tools: {
    advance: tool({
      description: 'Moves the fake clock forward.',
      inputSchema: Schema.Struct({ minutes: Schema.Number }),
      execute: ({ minutes }) => advance(minutes * 60_000),
    }),
  },
});
