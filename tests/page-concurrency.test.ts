import { constants, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { makeInstanceHost } from '../src/engine.ts';
import { ListRunRecords } from '../src/plugin.ts';
import { makePageHost } from '../studio/plugins.ts';
import { makeRun, tmp } from './kit.ts';

it('bounds concurrent run directory reads while listing every run', async () => {
  const data = tmp('page-concurrency');
  for (let i = 0; i < 32; i++) {
    const id = `r${i}`;
    mkdirSync(join(data, id));
    writeFileSync(join(data, id, 'run.json'), JSON.stringify(makeRun({ id })));
  }
  const root = realpathSync(data);
  let current = 0;
  let highest = 0;
  const open = fs.open.bind(fs);
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (typeof args[0] !== 'string' || !args[0].startsWith(`${root}/`) || !(Number(args[1]) & constants.O_DIRECTORY))
      return handle;
    current++;
    highest = Math.max(highest, current);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      current--;
    };
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const page = makePageHost(makeInstanceHost({ data }), 'dashboard');
    const runs = await page.call(ListRunRecords, {});
    expect(runs).toHaveLength(32);
    expect(highest).toBeGreaterThan(0);
    expect(highest).toBeLessThanOrEqual(8);
    expect(current).toBe(0);
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
});
