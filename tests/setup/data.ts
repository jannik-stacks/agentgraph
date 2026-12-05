import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { ConfigProvider, Effect } from 'effect';
import { afterAll, afterEach } from 'vitest';
import { readDataDir } from '../../src/plugin.ts';

const home = join(homedir(), '.agentgraph');

export const checkDataDir = () => {
  const data = resolve(
    Effect.runSync(
      Effect.orDie(readDataDir).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()))
    )
  );
  const inside = relative(home, data);
  if (!inside.startsWith('..') && !inside.startsWith('/'))
    throw new Error(`tests resolve the data dir to ${data}, inside ${home}; set AGENTGRAPH_DATA to a temporary dir`);
};

const own = mkdtempSync(join(tmpdir(), 'agentgraph-test-data-'));
process.env.AGENTGRAPH_DATA = own;
checkDataDir();
afterEach(checkDataDir);
afterAll(() => rmSync(own, { recursive: true, force: true }));
