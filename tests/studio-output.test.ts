import { Effect, Stream } from 'effect';
import { readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runActions } from '../src/actions.ts';
import { startOutputOwner, startStudioServer } from './studio.ts';

afterEach(() => vi.unstubAllEnvs());

const fetchAuthorized: typeof fetch = (input, init) => {
  const request = new Request(input, init);
  request.headers.set('authorization', 'Bearer api-secret');
  return fetch(request);
};

it('authorizes Studio reconnects to an independent engine without restarting its command', async () => {
  const owner = await startOutputOwner();
  vi.stubEnv('AGI_STUDIO_DATA', owner.data);
  vi.stubEnv('AGENTGRAPH_AUTH', 'token');
  vi.stubEnv('AGENTGRAPH_STUDIO_TOKEN', 'login-secret');
  vi.stubEnv('AGENTGRAPH_STUDIO_API_TOKEN', 'api-secret');
  const { server, base } = await startStudioServer();
  const read = (after: number) =>
    Effect.runPromise(
      runActions(`${base}/api/actions`, fetchAuthorized, actions =>
        Stream.runCollect(actions.output({ id: 'r1', session: 'command', after }))
      )
    );
  try {
    await owner.wait('paused', 20);
    const root = await realpath(owner.data);
    server.config.server.fs.allow.push(root);
    const [entry] = await readdir(join(root, 'r1', '.output'));
    const pointer = await fetchAuthorized(`${base}/@fs${join(root, 'r1', '.output', entry!, 'reader.json')}`);
    expect(pointer.status).toBe(403);
    expect(await pointer.text()).not.toContain('"secret"');
    const privatePaths = await Promise.all(
      ['/.output/reader.json', '/assets/%2eoutput/reader.json'].map(
        async path => (await fetchAuthorized(base + path)).status
      )
    );
    expect(privatePaths).toEqual([403, 403]);
    const refused = await fetch(`${base}/api/actions`, {
      method: 'POST',
      headers: { 'content-type': 'application/ndjson', 'x-agentgraph-user': 'local' },
      body: '{"_tag":"Request","id":"1","tag":"output","payload":{"id":"r1","session":"command","after":0},"headers":[]}\n',
    });
    expect(refused.status).toBe(401);
    const first = await Effect.runPromise(
      runActions(`${base}/api/actions`, fetchAuthorized, actions =>
        Stream.runCollect(actions.output({ id: 'r1', session: 'command', after: 0 }).pipe(Stream.take(20)))
      )
    );
    owner.child.send('resume20');
    await owner.wait('paused', 300);
    const recovered = read(20);
    owner.child.send('resume300');
    const rest = await recovered;
    const finished = await owner.wait('finished');
    expect(first.map(frame => frame.offset)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(rest.map(frame => frame.offset)).toEqual(Array.from({ length: 481 }, (_, i) => i + 21));
    expect(rest.at(-1)).toEqual({ type: 'exit', offset: 501, code: 3 });
    expect(finished.executions).toBe(1);
    expect(await read(501)).toEqual([]);
    await expect(
      Effect.runPromise(
        runActions(`${base}/api/actions?data=${encodeURIComponent(owner.data)}`, fetchAuthorized, actions =>
          Stream.runDrain(actions.output({ id: 'r1', session: 'command', after: 0 }))
        )
      )
    ).rejects.toThrow();
    owner.child.send('close');
    await owner.wait('closed');
    await expect(read(0)).rejects.toThrow();
  } finally {
    owner.child.kill();
    await server.close();
  }
});

it('disconnects an idle Studio follower without cancelling the primary and closes cleanly', async () => {
  const owner = await startOutputOwner('silent');
  vi.stubEnv('AGI_STUDIO_DATA', owner.data);
  vi.stubEnv('AGENTGRAPH_AUTH', 'none');
  const { server, base } = await startStudioServer();
  try {
    const first = await Effect.runPromise(
      runActions(`${base}/api/actions`, fetch, actions =>
        Stream.runCollect(actions.output({ id: 'r1', session: 'command', after: 0 }).pipe(Stream.take(1)))
      )
    );
    const controller = new AbortController();
    const idle = Effect.runPromise(
      runActions(`${base}/api/actions`, fetch, actions =>
        Stream.runDrain(actions.output({ id: 'r1', session: 'command', after: 1 }))
      ),
      { signal: controller.signal }
    ).catch(() => undefined);
    controller.abort();
    await idle;
    const again = await Effect.runPromise(
      runActions(`${base}/api/actions`, fetch, actions =>
        Stream.runCollect(actions.output({ id: 'r1', session: 'command', after: 0 }).pipe(Stream.take(1)))
      )
    );
    const following = Effect.runPromise(
      runActions(`${base}/api/actions`, fetch, actions =>
        Stream.runDrain(actions.output({ id: 'r1', session: 'command', after: 1 }))
      )
    ).catch(() => undefined);
    owner.child.send('close');
    const closed = await owner.wait('closed');
    await following;
    expect(first).toEqual([{ type: 'line', offset: 1, text: 'waiting' }]);
    expect(again).toEqual(first);
    expect(closed.executions).toBe(1);
  } finally {
    owner.child.kill();
    await server.close();
  }
});
