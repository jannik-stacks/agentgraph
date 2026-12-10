import { request as httpRequest } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readLocalHttp } from './doubles/http.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { Schema } from 'effect';
import { makeIssueSubject, makeRun, serveTestTool, tmp } from './kit.ts';
import { readPlugins } from '../src/plugin.ts';
import { makeProcessArgs } from '../src/serve.ts';
import { startTools } from '../src/tools.ts';

const endpoints: Awaited<ReturnType<typeof startTools>>[] = [];
const credential = 'engine-credential-material';
const directories: string[] = [];
const Query = Schema.Struct({ query: Schema.String });
type Run = Parameters<typeof serveTestTool<typeof Query.Type>>[1];
const startServed = async (
  run: Run,
  trace: Parameters<typeof startTools>[2],
  route?: Parameters<typeof startTools>[4],
  hidden?: Parameters<typeof startTools>[5],
  timeout?: Parameters<typeof startTools>[6],
  shown: Partial<Pick<Awaited<ReturnType<typeof serveTestTool>>['entry'], 'description' | 'input'>> = {},
  lookup?: () => Promise<void>
) => {
  const dir = tmp('endpoint');
  directories.push(dir);
  const { entry, context } = await serveTestTool(Query, run, lookup);
  return startTools(
    { issues: { ...entry, ...shown } },
    context,
    trace,
    { session: 'test-session' },
    route,
    hidden,
    timeout
  );
};
const open = async (run: Run, timeout = 30000, lookup?: () => Promise<void>) => {
  const trace: Parameters<Parameters<typeof startTools>[2]>[0][] = [];
  const endpoint = await startServed(
    run,
    event => {
      trace.push(event);
    },
    undefined,
    [credential],
    timeout,
    {},
    lookup
  );
  endpoints.push(endpoint);
  const request = (body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
    readLocalHttp(endpoint.url, {
      method,
      headers: {
        Authorization: `Bearer ${endpoint.secret}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...headers,
      },
      ...(method !== 'GET' && { body: JSON.stringify(body) }),
    });
  const call = (query: unknown) =>
    request({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'issues', arguments: { query } } });
  return { endpoint, request, call, trace };
};
afterEach(async () => {
  await Promise.all(endpoints.splice(0).map(endpoint => endpoint.close()));
  directories.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

it('lists only allowed tools, validates input, and scrubs results and traces', async () => {
  const { request, call, trace } = await open(async ({ query }) => (query === 'big' ? 'x'.repeat(16385) : query));
  const listed = await (await request({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['issues']);
  const result = await (await call(credential)).json();
  expect(result.result).toMatchObject({ content: [{ text: '[redacted]' }], isError: false });
  expect(trace[0]).toMatchObject({
    name: 'issues',
    input: { query: '[redacted]' },
    output: '[redacted]',
    ms: expect.any(Number),
  });
  expect((await (await call(42)).json()).result.isError).toBe(true);
  expect((await (await call('big')).json()).result).toMatchObject({
    isError: true,
    content: [{ text: 'tool output exceeds 16384 bytes' }],
  });
});

it.each([
  [{ Host: 'untrusted.example' }, 'POST', 403],
  [{ Origin: 'http://untrusted.example' }, 'POST', 403],
  [{ Authorization: 'Bearer wrong' }, 'POST', 401],
  [{ Authorization: '' }, 'POST', 401],
  [{}, 'GET', 405],
] as const)('rejects invalid request headers %j', async (headers, method, status) => {
  const { request } = await open(async () => 'ok');
  expect((await request({}, headers, method)).status).toBe(status);
});

it('rejects oversized bodies and keeps permits until timed-out native work drains', async () => {
  let finish!: (value: string) => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => {
    started = resolve;
  });
  const native = new Promise<string>(resolve => {
    finish = resolve;
  });
  let count = 0;
  const { request, call, trace } = await open(async () => {
    if (++count === 4) started();
    return native;
  }, 100);
  expect((await request({ padding: 'x'.repeat(65537) })).status).toBe(413);
  const blocked = Promise.all(Array.from({ length: 4 }, () => call('wait')));
  await ready;
  expect((await call('overflow')).status).toBe(429);
  const timed = await blocked;
  expect((await Promise.all(timed.map(response => response.json()))).map(body => body.result.isError)).toEqual([
    true,
    true,
    true,
    true,
  ]);
  expect((await (await call('blocked')).json()).result).toMatchObject({
    isError: true,
    content: [{ text: 'tool concurrency limit reached' }],
  });
  expect(trace.every(event => event.ok === false)).toBe(true);
  finish('done');
});

it('serves the SDK client and revokes its endpoint on session close', async () => {
  const { endpoint } = await open(async ({ query }) => query);
  const client = new Client({ name: 'agentgraph-test', version: '1.0.0' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint.url), {
        fetch: readLocalHttp,
        requestInit: { headers: { Authorization: `Bearer ${endpoint.secret}` } },
      }) as Parameters<Client['connect']>[0]
    );
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['issues']);
    expect(await client.callTool({ name: 'issues', arguments: { query: 'cache' } })).toMatchObject({
      content: [{ text: 'cache' }],
      isError: false,
    });
  } finally {
    await client.close();
  }
  await endpoint.close();
  endpoints.splice(endpoints.indexOf(endpoint), 1);
  await expect(readLocalHttp(endpoint.url, { method: 'POST' })).rejects.toThrow();
});

it('ends a request whose body never finishes', async () => {
  const { endpoint } = await open(async () => 'ok', 30);
  const url = new URL(endpoint.url);
  const host = url.host;
  url.hostname = '127.0.0.1';
  const status = await new Promise<number>(resolve => {
    const outgoing = httpRequest(
      url,
      { method: 'POST', headers: { Host: host, Authorization: `Bearer ${endpoint.secret}` } },
      response => resolve(response.statusCode!)
    );
    outgoing.once('error', () => resolve(0));
    outgoing.write('{');
  });
  expect(status).toBe(408);
});

it('rejects the wrong session path and peers outside its allowed subnet', async () => {
  const { endpoint } = await open(async () => 'ok');
  const wrong = new URL(endpoint.url);
  wrong.pathname = '/unknown';
  expect((await readLocalHttp(wrong, { method: 'POST' })).status).toBe(404);
  const blocked = await startServed(
    async () => 'ok',
    () => {},
    {
      host: '127.0.0.1',
      subnet: '192.0.2.0/24',
    }
  );
  endpoints.push(blocked);
  expect((await readLocalHttp(blocked.url, { method: 'POST' })).status).toBe(403);
});

it('scrubs a credential from a tool error in the result and the trace', async () => {
  const { call, trace } = await open(async () => {
    throw new Error(credential);
  });
  const { result } = await (await call('error')).json();
  expect(result).toMatchObject({ content: [{ text: expect.stringMatching(/Error: \[redacted\]$/) }], isError: true });
  expect(JSON.stringify([result, trace])).not.toContain(credential);
  expect(trace[0]?.output).toMatch(/Error: \[redacted\]$/);
});

it('does not expose errors thrown by its trace sink', async () => {
  const endpoint = await startServed(
    async () => 'ok',
    () => {
      throw new Error(credential);
    }
  );
  endpoints.push(endpoint);
  const response = await readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'issues', arguments: { query: 'test' } },
    }),
  });
  expect((await response.json()).result).toMatchObject({
    isError: true,
    content: [{ text: 'tool trace could not be written' }],
  });
});

it('bounds and scrubs descriptions, schemas and large trace inputs', async () => {
  const endpoint = await startServed(
    async () => 'ok',
    () => {},
    undefined,
    [credential],
    undefined,
    {
      description: `${credential} ${'x'.repeat(4096)}`,
      input: { type: 'object', properties: { query: { type: 'string', default: credential } } },
    }
  );
  endpoints.push(endpoint);
  const response = await readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const shown = (await response.json()).result.tools[0];
  expect(shown.description.length).toBe(2048);
  expect(shown.description).not.toContain(credential);
  expect(shown.inputSchema.properties.query.default).toBe('[redacted]');
  await expect(
    startServed(
      async () => 'ok',
      () => {},
      undefined,
      undefined,
      undefined,
      {
        input: { type: 'object', description: 'x'.repeat(16385) },
      }
    )
  ).rejects.toThrow('tool schema exceeds 16384 bytes');
  const opened = await open(async ({ query }) => query);
  await opened.call('x'.repeat(4096));
  expect(opened.trace[0]?.input).toHaveLength(2048);
  expect(opened.trace[0]?.output).toHaveLength(2048);
});

it('records a bounded failure when deeply nested input cannot be serialized', async () => {
  const { endpoint, trace } = await open(async ({ query }) => query);
  const body =
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"issues","arguments":{"query":"ok","nested":' +
    '['.repeat(6000) +
    '0' +
    ']'.repeat(6000) +
    '}}}';
  const response = await readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body,
  });
  expect((await response.json()).result).toMatchObject({
    isError: true,
    content: [{ text: 'tool input could not be recorded' }],
  });
  expect(trace[0]).toMatchObject({ input: '[input omitted]', ok: false });
});

it.each(['', '0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0'])(
  'refuses wildcard listen address %s',
  async host => {
    await expect(
      startServed(
        async () => 'ok',
        () => {},
        {
          host,
          subnet: '127.0.0.0/8',
        }
      )
    ).rejects.toThrow('tools need a specific IP listen address');
  }
);

it('does not run a tool whose run lookup finishes after cancellation', async () => {
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => {
    started = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let lookups = 0;
  const run = vi.fn(async () => 'executed');
  const { call } = await open(run, 60, async () => {
    if (++lookups === 4) started();
    await gate;
  });
  const pending = Promise.all(Array.from({ length: 4 }, () => call('wait')));
  await ready;
  await pending;
  expect((await (await call('blocked')).json()).result).toMatchObject({
    isError: true,
    content: [{ text: 'tool concurrency limit reached' }],
  });
  expect(run).not.toHaveBeenCalled();
  release();
  expect((await (await call('fresh')).json()).result).toMatchObject({
    isError: false,
    content: [{ text: 'executed' }],
  });
  expect(run).toHaveBeenCalledTimes(1);
});

it('finishes cancellation tracing before closing without waiting for native work', async () => {
  let started!: () => void;
  let recorded!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => {
    started = resolve;
  });
  const tracing = new Promise<void>(resolve => {
    recorded = resolve;
  });
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const endpoint = await startServed(
    () => {
      started();
      return new Promise<string>(() => {});
    },
    async () => {
      recorded();
      await gate;
    }
  );
  const pending = readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'issues', arguments: { query: 'wait' } },
    }),
  }).catch(() => undefined);
  await ready;
  let closed = false;
  const closing = endpoint.close().then(() => {
    closed = true;
  });
  await tracing;
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    expect(closed).toBe(false);
    await expect(readLocalHttp(endpoint.url, { method: 'POST' })).rejects.toThrow();
  } finally {
    release();
    await closing;
    await pending;
  }
  expect(closed).toBe(true);
});

it('releases request permits when clients disconnect', async () => {
  let started!: () => void;
  let stopped!: () => void;
  const { endpoint, request, trace } = await open(
    async (_input, { signal }) =>
      new Promise<string>(resolve => {
        started();
        signal.addEventListener(
          'abort',
          () => {
            stopped();
            resolve('cancelled');
          },
          { once: true }
        );
      })
  );
  for (let index = 0; index < 4; index++) {
    const ready = new Promise<void>(resolve => {
      started = resolve;
    });
    const settled = new Promise<void>(resolve => {
      stopped = resolve;
    });
    const controller = new AbortController();
    const pending = readLocalHttp(endpoint.url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${endpoint.secret}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: index,
        method: 'tools/call',
        params: { name: 'issues', arguments: { query: 'cancel' } },
      }),
    }).catch(() => undefined);
    await ready;
    controller.abort();
    await settled;
    await pending;
  }
  await vi.waitFor(() => expect(trace).toHaveLength(4));
  expect((await request({ jsonrpc: '2.0', id: 5, method: 'tools/list' })).status).toBe(200);
});

it('uploads binary files through the authenticated session route and reads copied bytes', async () => {
  const { endpoint, call, trace } = await open(async ({ query }, { readFile }) => {
    const file = await readFile!(query);
    return JSON.stringify({ type: file.type, bytes: [...file.bytes] });
  });
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const put = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: bytes,
  });
  const ref = await put.text();
  const result = await call(ref);
  expect(put.status).toBe(201);
  expect(await result.json()).toMatchObject({
    result: { isError: false, content: [{ text: JSON.stringify({ type: 'image/png', bytes: [...bytes] }) }] },
  });
  expect(trace.filter(event => event.name.startsWith('file_'))).toEqual([
    expect.objectContaining({
      name: 'file_put',
      input: {
        ref,
        bytes: 8,
        type: 'image/png',
        hash: '4c4b6a3be1314ab86138bef4314dde022e600960d8689a2c8f8631802d20dab6',
        session: 'test-session',
      },
    }),
    expect.objectContaining({
      name: 'file_read',
      input: {
        ref,
        bytes: 8,
        type: 'image/png',
        hash: '4c4b6a3be1314ab86138bef4314dde022e600960d8689a2c8f8631802d20dab6',
        session: 'test-session',
      },
    }),
  ]);
});

it('delivers an uploaded image to a served tool before recording its receipt', async () => {
  const dir = tmp('served-file');
  directories.push(dir);
  const registry = await readPlugins(
    [],
    { './tooled.ts': { container: true } },
    {
      dir: new URL('./fixtures/remote/', import.meta.url).pathname,
      launch: makeProcessArgs,
      data: dir,
    }
  );
  const trace: Parameters<Parameters<typeof startTools>[2]>[0][] = [];
  let rejectReceipt = false;
  let holdReceipt = false;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const endpoint = await startTools(
    { image: registry.tools['tooled.image']! },
    {
      run: { id: 'r1' },
      open: (plugin, operation, signal) => {
        const host = registry.openRequests(plugin, { data: dir, env: {} }, signal, undefined, operation);
        return {
          ...host,
          send: (tag, digest, input, signal) =>
            tag === 'run.read'
              ? Promise.resolve({ run: makeRun({ id: 'r1', subject: makeIssueSubject(7) }) })
              : host.send!(tag, digest, input, signal),
        };
      },
    },
    async event => {
      if (holdReceipt && event.name === 'file_read') {
        entered.resolve();
        await release.promise;
      }
      if (rejectReceipt && event.name === 'file_read') throw new Error('receipt unavailable');
      trace.push(event);
    },
    { session: 's1' }
  );
  endpoints.push(endpoint);
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);
  const put = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: bytes,
  });
  const ref = await put.text();
  const response = await readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'image', arguments: { query: ref } },
    }),
  });
  expect(await response.json()).toMatchObject({
    result: { isError: false, content: [{ text: JSON.stringify({ type: 'image/png', bytes: [...bytes] }) }] },
  });
  expect(trace.filter(event => event.name.startsWith('file_')).map(event => event.name)).toEqual([
    'file_put',
    'file_read',
  ]);
  rejectReceipt = true;
  const second = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: bytes,
  });
  const failedRef = await second.text();
  const failed = await readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'image', arguments: { query: failedRef } },
    }),
  });
  expect(await failed.json()).toMatchObject({ result: { isError: true } });
  expect(trace.filter(event => event.name === 'file_read')).toHaveLength(1);
  rejectReceipt = false;
  const retry = await readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'image', arguments: { query: failedRef } },
    }),
  });
  expect(await retry.json()).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringContaining('unknown, expired or outside this session') }] },
  });
  const third = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: bytes,
  });
  const cancelledRef = await third.text();
  holdReceipt = true;
  const controller = new AbortController();
  const cancelled = readLocalHttp(endpoint.url, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'image', arguments: { query: cancelledRef } },
    }),
  }).catch(() => undefined);
  await entered.promise;
  expect(trace.filter(event => event.name === 'file_read')).toHaveLength(1);
  controller.abort();
  release.resolve();
  await cancelled;
  endpoints.splice(endpoints.indexOf(endpoint), 1);
  await endpoint.close();
  expect(trace.filter(event => event.name === 'file_read').map(event => event.input)).toEqual([
    expect.objectContaining({ ref }),
    expect.objectContaining({ ref: cancelledRef }),
  ]);
});

it('counts binary chunks before a lying Content-Length finishes', async () => {
  const { endpoint, trace } = await open(async () => 'unused');
  const completed = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: new Uint8Array(10 * 1024 * 1024 + 1),
  });
  expect(completed.status).toBe(400);
  expect(await completed.text()).toBe('File upload: exceeds 10 MiB');
  expect(trace).toEqual([]);
  const url = new URL(`${endpoint.url}/files`);
  const response = await new Promise<{ status: number; text: string } | { code: string }>((resolve, reject) => {
    const pending = httpRequest(
      {
        hostname: '127.0.0.1',
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          Host: url.host,
          Authorization: `Bearer ${endpoint.secret}`,
          'Content-Length': String(20 * 1024 * 1024),
        },
      },
      incoming => {
        let text = '';
        incoming.on('data', chunk => {
          text += chunk.toString();
        });
        incoming.on('end', () => {
          resolve({ status: incoming.statusCode!, text });
          pending.destroy();
        });
      }
    );
    pending.on('error', error => {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ECONNRESET' || code === 'EPIPE') resolve({ code });
      else reject(error);
    });
    pending.write(Buffer.alloc(11 * 1024 * 1024));
  });
  expect([
    { status: 400, text: 'File upload: exceeds 10 MiB' },
    { code: 'ECONNRESET' },
    { code: 'EPIPE' },
  ]).toContainEqual(response);
  expect(trace).toEqual([]);
  const small = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: new Uint8Array([255, 216, 255]),
  });
  const ref = await small.text();
  expect(small.status).toBe(201);
  expect(ref).toMatch(/^file_[a-f0-9]{64}$/);
  expect(trace).toEqual([
    expect.objectContaining({
      name: 'file_put',
      input: {
        ref,
        bytes: 3,
        type: 'image/jpeg',
        hash: '6e568e1f67fba258184c78181539e5e8fdee447e49bb706fc0ea34fbf12336a5',
        session: 'test-session',
      },
      ok: true,
    }),
  ]);
});

it('cancels an incomplete binary upload when the session closes', async () => {
  const { endpoint, trace } = await open(async () => 'unused');
  const uploaded = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: new Uint8Array([255, 216, 255]),
  });
  expect(uploaded.status).toBe(201);
  trace.length = 0;
  const url = new URL(`${endpoint.url}/files`);
  const pending = httpRequest({
    hostname: '127.0.0.1',
    port: url.port,
    path: url.pathname,
    method: 'POST',
    headers: { Host: url.host, Authorization: `Bearer ${endpoint.secret}` },
  });
  const stopped = new Promise<void>(resolve => pending.once('error', () => resolve()));
  pending.write(Buffer.from('89504e470d0a1a0a', 'hex'));
  await new Promise<void>(resolve => setImmediate(resolve));
  endpoints.splice(endpoints.indexOf(endpoint), 1);
  await endpoint.close();
  await stopped;
  expect(trace).toEqual([]);
});

it('rejects a read callback retained after its tool call ends', async () => {
  let read!: (ref: string) => Promise<unknown>;
  const { call } = await open(async (_input, { readFile }) => {
    read = readFile!;
    return 'done';
  });
  await call('unused');
  await expect(read('retained')).rejects.toThrow('File retained: tool request closed');
});

it('waits for detached file-read traces before closing the session', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let recorded!: () => void;
  const tracing = new Promise<void>(resolve => {
    recorded = resolve;
  });
  let read: Promise<unknown> | undefined;
  const endpoint = await startServed(
    async ({ query }, { readFile }) => {
      read = readFile!(query).catch((error: Error) => error.message);
      return 'done';
    },
    async event => {
      if (event.name === 'file_read') {
        recorded();
        await gate;
      }
    }
  );
  const put = await readLocalHttp(`${endpoint.url}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${endpoint.secret}` },
    body: new Uint8Array([255, 216, 255]),
  });
  const ref = await put.text();
  await readLocalHttp(endpoint.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${endpoint.secret}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'issues', arguments: { query: ref } },
    }),
  });
  await tracing;
  let closed = false;
  const closing = endpoint.close().then(() => {
    closed = true;
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    expect(closed).toBe(false);
  } finally {
    release();
    await closing;
  }
  expect(await read).toContain(`File ${ref}:`);
});
