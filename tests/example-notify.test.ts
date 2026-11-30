import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { readPlugins } from '../src/plugin.ts';
import { runSteps } from '../src/run/steps.ts';
import type { Graph } from '../src/folder.ts';
import { fakeDocker, reply, start } from './fixtures.ts';
import { fresh, graph, services, w, world } from './world.ts';
import { tmp } from './kit.ts';

const examples = join(import.meta.dirname, '../examples/plugins');

const load = async (settings: object): Promise<Graph> => {
  const loaded = await readPlugins([], { './notify.ts': settings }, { dir: examples });
  return {
    ...graph,
    registry: {
      ...graph.registry,
      hooks: loaded.hooks,
      contexts: { ...graph.registry.contexts, ...loaded.contexts },
    },
  };
};

const ask = [start('t1'), reply({ kind: 'ask', question: 'Which greeting?' })];

describe('the notify example', () => {
  beforeAll(() => fakeDocker().restore);

  it('writes a line to a file when a run starts and parks with a question', async () => {
    const file = join(tmp('notify'), 'runs.log');
    const where = world();
    await services(where, [ask]).run(runSteps(w, fresh(), await load({ file })));
    expect(readFileSync(file, 'utf8')).toBe('run-7 working\nrun-7 needs-answer\n');
  });

  it('posts each line to a webhook', async () => {
    const posted: string[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => (body += chunk));
      request.on('end', () => (posted.push(JSON.parse(body).text), response.end()));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const where = world();
    await services(where, [ask]).run(runSteps(w, fresh(), await load({ url })));
    server.close();
    expect(posted).toEqual(['run-7 working', 'run-7 needs-answer']);
  });
});
