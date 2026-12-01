import { spawnSync } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, uptime } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createLoopLock,
  findLoopLock,
  isLockedByOtherProcess,
  isOwnerRunning,
  readLoopHolder,
  waitForLock,
} from '../src/owner.ts';
import { tmp } from './kit.ts';

const lock = (pid: number, at?: Date) => {
  const unit = join(tmp('owner'), 'unit');
  mkdirSync(join(unit, '..'), { recursive: true });
  writeFileSync(`${unit}.lock`, String(pid));
  if (at) utimesSync(`${unit}.lock`, at, at);
  return unit;
};

describe('isLockedByOtherProcess', () => {
  it('rejects an empty owner instead of treating reserved work as free', () => {
    const unit = lock(process.pid);
    writeFileSync(`${unit}.lock`, '');
    expect(() => isLockedByOtherProcess(unit)).toThrow('owner record is empty');
  });

  it('is locked while another running process holds it', () => {
    expect(isLockedByOtherProcess(lock(process.ppid))).toBe(true);
  });

  it('is free when the holder exited, is this process, or there is no lock', () => {
    expect(isLockedByOtherProcess(lock(spawnSync('true').pid!))).toBe(false);
    expect(isLockedByOtherProcess(lock(process.pid))).toBe(false);
    expect(isLockedByOtherProcess(join(tmp('owner'), 'none'))).toBe(false);
  });

  it('is free when the lock was written before the machine booted, even if its pid runs again', () => {
    const beforeBoot = new Date(Date.now() - uptime() * 1000 - 3_600_000);
    expect(isLockedByOtherProcess(lock(process.ppid, beforeBoot))).toBe(false);
  });
});

describe('isOwnerRunning', () => {
  it('drops a holder on this host once its pid exits, even with a fresh heartbeat', () => {
    const previous = process.env.AGENTGRAPH_STATE;
    process.env.AGENTGRAPH_STATE = tmp('state');
    try {
      mkdirSync(join(process.env.AGENTGRAPH_STATE, 'owners'));
      writeFileSync(join(process.env.AGENTGRAPH_STATE, 'owners', 'beat'), '');
      const dead = spawnSync('true').pid!;
      expect([isOwnerRunning(`${dead}:beat:${hostname()}`), isOwnerRunning(`${dead}:beat:elsewhere`)]).toEqual([
        false,
        true,
      ]);
    } finally {
      if (previous === undefined) delete process.env.AGENTGRAPH_STATE;
      else process.env.AGENTGRAPH_STATE = previous;
    }
  });

  it('trusts a running pid only when its label was written since boot', () => {
    expect(isOwnerRunning(String(process.ppid))).toBe(true);
    expect(isOwnerRunning(String(process.ppid), Date.now() - uptime() * 1000 - 3_600_000)).toBe(false);
  });
});

describe('readLoopHolder', () => {
  it('ignores a loop lock written before boot, even if its pid runs again', async () => {
    vi.stubEnv('AGENTGRAPH_STATE', tmp('state'));
    const checkout = tmp('checkout');
    const path = findLoopLock(checkout);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, `${process.ppid}:other:${hostname()}:lease`);
    const beforeBoot = new Date(Date.now() - uptime() * 1000 - 3_600_000);
    utimesSync(path, beforeBoot, beforeBoot);
    expect(readLoopHolder(checkout)).toBeUndefined();
    await (await createLoopLock(checkout)).release();
    vi.unstubAllEnvs();
  });
});

describe('waitForLock', () => {
  it('lets one holder in at a time and hands the lock over on release', async () => {
    const previous = process.env.AGENTGRAPH_STATE;
    process.env.AGENTGRAPH_STATE = tmp('state');
    const order: string[] = [];
    const hold = async (name: string) => {
      const release = await waitForLock('images');
      order.push(`${name} in`);
      await new Promise(done => setTimeout(done, 50));
      order.push(`${name} out`);
      await release();
    };
    try {
      await Promise.all([hold('a'), hold('b')]);
    } finally {
      if (previous === undefined) delete process.env.AGENTGRAPH_STATE;
      else process.env.AGENTGRAPH_STATE = previous;
    }
    expect(order.join(' ')).toMatch(/^(\w) in \1 out (\w) in \2 out$/);
  });
});
