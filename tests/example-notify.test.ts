import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { makeDispatch } from '../src/dispatch.ts';
import { definePlugin, type HookContext, readPlugins } from '../src/plugin.ts';
import { ReadStatus } from '../src/plugins/status.ts';
import { makeIssueSubject, makeRun, makeTestHookContext, tmp } from './kit.ts';

let shown: string | undefined;
const tracker = definePlugin({
  name: 'tracker',
  handles: [ReadStatus],
  hooks: { 'subject.status': async () => shown as never },
});

const notify = async (settings: object, statuses: string[]) => {
  const registry = await readPlugins(
    [tracker],
    { './notify.ts': settings },
    { dir: join(import.meta.dirname, '../examples/plugins') }
  );
  const binding = { caller: 'engine', subject: { plugin: 'tracker', id: '7' }, operation: 'status' };
  const context = makeDispatch(registry, plugin => ({
    ...makeTestHookContext(),
    ...registry.contexts[plugin]!({ data: tmp('notify'), env: {} }),
  }))('notify', binding) as HookContext<unknown>;
  const run = { ...makeRun({ id: 'run-7' }), subject: makeIssueSubject(7), instance: 'app' };
  for (const to of statuses) {
    shown = to;
    await registry.hooks.find(h => h.plugin === 'notify')!.status!({ run }, context);
  }
};

const posted: { type: string | undefined; text: string }[] = [];
const server = createServer((request, response) => {
  let body = '';
  request.on('data', chunk => (body += chunk));
  request.on('end', () => {
    posted.push({ type: request.headers['content-type'], text: JSON.parse(body).text });
    response.statusCode = request.url === '/down' ? 500 : 200;
    response.end();
  });
});
const url = new Promise<string>(resolve =>
  server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
);
afterAll(() => server.close());

describe('the notify example', () => {
  it('writes a line to a file for each status a run moves through', async () => {
    const file = join(tmp('notify'), 'runs.log');
    await notify({ file }, ['working', 'needs-answer', 'working', 'done']);
    await notify({ file }, ['stopped']);
    expect(readFileSync(file, 'utf8')).toBe(
      'run-7 working\nrun-7 needs-answer\nrun-7 working\nrun-7 done\nrun-7 stopped\n'
    );
  });

  it('posts each line as JSON and fails when the webhook refuses it', async () => {
    await notify({ url: `${await url}/ok` }, ['working']);
    await expect(notify({ url: `${await url}/down` }, ['done'])).rejects.toThrow('answered 500');
    expect(posted).toEqual([
      { type: 'application/json', text: 'run-7 working' },
      { type: 'application/json', text: 'run-7 done' },
    ]);
  });
});
