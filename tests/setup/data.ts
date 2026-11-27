import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { Effect } from 'effect';
import { afterEach } from 'vitest';
import { readDataDir } from '../../src/plugin.ts';

const home = join(homedir(), '.agentgraph');

const checkDataDir = () => {
  const data = resolve(Effect.runSync(Effect.orDie(readDataDir)));
  const inside = relative(home, data);
  if (!inside.startsWith('..') && !inside.startsWith('/'))
    throw new Error(`tests resolve the data dir to ${data}, inside ${home}; set AGENTGRAPH_DATA to a temporary dir`);
};

checkDataDir();
afterEach(checkDataDir);
