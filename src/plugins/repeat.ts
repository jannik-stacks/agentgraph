import { setTimeout as sleep } from 'node:timers/promises';

const loops = new Map<string, { controller: AbortController; ended: Promise<unknown> }>();

/**
 * Aborts the loop under `key` and waits for its current pass to end. When `running`, starts a new loop: runs `pass`,
 * waits for it, then runs it again after the milliseconds it returned. A pass that throws ends the loop;
 * the first pass throws to the caller.
 */
export const repeatPass = async (key: string, running: boolean, pass: (signal: AbortSignal) => Promise<number>) => {
  const old = loops.get(key);
  loops.delete(key);
  old?.controller.abort();
  await old?.ended;
  if (!running) return;
  const controller = new AbortController();
  const { signal } = controller;
  const first = pass(signal);
  const ended = (async () => {
    let ms = await first;
    while (await sleep(ms, true, { signal }).catch(() => false)) ms = await pass(signal);
  })().catch(() => undefined);
  loops.set(key, { controller, ended });
  await first;
};
