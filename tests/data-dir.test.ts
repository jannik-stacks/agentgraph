import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkDataDir } from './setup/data.ts';

const home = join(homedir(), '.agentgraph');

describe('the test data dir guard', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [home, 'inside'],
    [join(home, 'runs'), 'inside'],
    [`${home}-other`, undefined],
  ])('checks %s', (data, error) => {
    vi.stubEnv('AGENTGRAPH_DATA', data);
    const result = (() => {
      try {
        checkDataDir();
        return undefined;
      } catch (e) {
        return (e as Error).message.includes(`, ${error} `) ? error : (e as Error).message;
      }
    })();
    expect(result).toBe(error);
  });
});
