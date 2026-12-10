import { expect, it, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileStore, Store } from '../src/store.ts';
import { serveTestTool, tmp } from './kit.ts';
import { Effect, Schema } from 'effect';
import { startTools } from '../src/tools.ts';
import { readLocalHttp } from './doubles/http.ts';

const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const sessions: Awaited<ReturnType<typeof startTools>>[] = [];
const directories: string[] = [];
const open = async (trace: Parameters<typeof startTools>[2] = () => {}) => {
  const data = tmp('uploads');
  directories.push(data);
  const { entry, context } = await serveTestTool(Schema.Struct({ ref: Schema.String }), async ({ ref }, ctx) => {
    const file = await ctx.readFile!(ref);
    return { bytes: [...file.bytes.subarray(0, image.length)], type: file.type };
  });
  const storage = {
    session: 'test-session',
    save: (bytes: Uint8Array, signal: AbortSignal) =>
      Effect.runPromise(
        Effect.flatMap(Store, store => store.putFile(bytes, signal)).pipe(Effect.provide(fileStore(data)))
      ),
  };
  const endpoint = await startTools({ read: entry }, context, trace, storage);
  sessions.push(endpoint);
  const headers = { Authorization: `Bearer ${endpoint.secret}` };
  return {
    endpoint,
    data,
    put: async (bytes = image) => {
      const response = await readLocalHttp(`${endpoint.url}/files`, { method: 'POST', headers, body: bytes });
      const text = await response.text();
      if (response.status !== 201) throw new Error(text || `file upload HTTP ${response.status}`);
      return text;
    },
    read: async (ref: string) => {
      const response = await readLocalHttp(endpoint.url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'read', arguments: { ref } },
        }),
      });
      const result = (await response.json()).result;
      if (result.isError) throw new Error(result.content[0].text);
      return JSON.parse(result.content[0].text);
    },
  };
};
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.close()));
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('scopes random handles and consumes reads with metadata only', async () => {
  const events: unknown[] = [];
  const files = await open(event => {
    if (event.name.startsWith('file_')) events.push({ name: event.name, input: event.input });
  });
  const ref = await files.put();
  expect(ref).toMatch(/^file_[a-f0-9]{64}$/);
  expect(await files.read(ref)).toEqual({ bytes: [...image], type: 'image/png' });
  const hash = createHash('sha256').update(image).digest('hex');
  expect(events).toEqual([
    { name: 'file_put', input: { ref, bytes: 8, type: 'image/png', hash, session: 'test-session' } },
    { name: 'file_read', input: { ref, bytes: 8, type: 'image/png', hash, session: 'test-session' } },
  ]);
  await expect(files.read(ref)).rejects.toThrow(`File ${ref}: unknown, expired or outside this session`);
  const other = await open();
  await expect(other.read(ref)).rejects.toThrow(ref);
  await expect(files.read('guessed')).rejects.toThrow('File guessed: unknown, expired or outside this session');
  sessions.splice(sessions.indexOf(files.endpoint), 1);
  await files.endpoint.close();
  const resumed = await open();
  await expect(resumed.read(ref)).rejects.toThrow('expired');
});

it.each([
  ['wrong magic', new Uint8Array([1, 2, 3]), 'magic'],
  ['oversize', new Uint8Array(10 * 1024 * 1024 + 1), '10 MiB'],
])('rejects %s', async (_name, bytes, why) => {
  await expect((await open()).put(bytes)).rejects.toThrow(why);
});

it('accepts JPEG magic', async () => {
  const files = await open();
  const ref = await files.put(new Uint8Array([255, 216, 255]));
  expect((await files.read(ref)).type).toBe('image/jpeg');
});

it('accepts more than 32 sequential uploads when each handle is consumed', async () => {
  const files = await open();
  const results = [];
  for (let index = 0; index < 40; index++) results.push(await files.read(await files.put()));
  expect(results).toEqual(Array.from({ length: 40 }, () => ({ bytes: [...image], type: 'image/png' })));
});

it('allows only one concurrent read to consume a handle', async () => {
  const files = await open();
  const ref = await files.put();
  const results = await Promise.allSettled([files.read(ref), files.read(ref)]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
});

it('caps unread file count', async () => {
  const files = await open();
  const ref = await files.put();
  for (let index = 0; index < 31; index++) await files.put();
  await expect(files.put()).rejects.toThrow('held file count limit');
  await files.read(ref);
  expect(await files.put()).toMatch(/^file_/);
  await expect(files.put()).rejects.toThrow('held file count limit');
});

it('caps retained bytes', async () => {
  const files = await open();
  const bytes = new Uint8Array(10 * 1024 * 1024);
  bytes.set(image);
  const ref = await files.put(bytes);
  for (let index = 0; index < 5; index++) await files.put(bytes);
  await expect(files.put(bytes)).rejects.toThrow('byte limit');
  await files.read(ref);
  expect(await files.put(bytes)).toMatch(/^file_/);
  await expect(files.put(bytes)).rejects.toThrow('byte limit');
});

it('counts rejected input toward cumulative quota', async () => {
  const files = await open();
  const failures = [];
  for (const mib of [...Array<number>(25).fill(10), 6])
    failures.push(await files.put(new Uint8Array(mib * 1024 * 1024)).catch(error => error.message));
  expect(failures.every(message => message.includes('magic bytes'))).toBe(true);
  await expect(files.put()).rejects.toThrow('input byte limit');
});

it('caps concurrent uploads', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let ready!: () => void;
  const started = new Promise<void>(resolve => {
    ready = resolve;
  });
  let count = 0;
  const files = await open(async event => {
    if (event.name === 'file_put') {
      if (++count === 2) ready();
      await gate;
    }
  });
  const pending = [files.put(), files.put()];
  await started;
  try {
    await expect(files.put()).rejects.toThrow('concurrent');
  } finally {
    release();
  }
  expect(await Promise.all(pending)).toHaveLength(2);
});

it('reserves bytes before tracing concurrent puts near the session quota', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let ready!: () => void;
  const started = new Promise<void>(resolve => {
    ready = resolve;
  });
  let held = false;
  const records: unknown[] = [];
  const files = await open(async event => {
    if (held && event.name === 'file_put') {
      records.push(event.input);
      ready();
      await gate;
    }
  });
  const bytes = new Uint8Array(10 * 1024 * 1024);
  bytes.set(image);
  for (let index = 0; index < 6; index++) await files.put(bytes);
  held = true;
  const smaller = bytes.subarray(0, 3 * 1024 * 1024);
  const pending = files.put(smaller);
  await started;
  try {
    await expect(files.put(smaller)).rejects.toThrow('byte limit');
  } finally {
    release();
  }
  expect(await pending).toMatch(/^file_/);
  expect(records).toHaveLength(1);
});

it.each([
  ['PNG', image],
  ['JPEG', new Uint8Array([255, 216, 255])],
])('keeps old archived bytes and releases new %s uploads', async (_name, bytes) => {
  const events: Parameters<Parameters<typeof startTools>[2]>[0][] = [];
  const files = await open(event => {
    events.push(event);
  });
  const archived = new Uint8Array([1, 2, 3]);
  const oldHash = await Effect.runPromise(
    Effect.flatMap(Store, store => store.putFile(archived, new AbortController().signal)).pipe(
      Effect.provide(fileStore(files.data))
    )
  );
  await files.put(bytes);
  sessions.splice(sessions.indexOf(files.endpoint), 1);
  await files.endpoint.close();
  const hash = createHash('sha256').update(bytes).digest('hex');
  expect([...readFileSync(join(files.data, 'files', oldHash))]).toEqual([...archived]);
  expect(existsSync(join(files.data, 'files', hash))).toBe(false);
  expect(events[0]?.input).toEqual({
    ref: expect.stringMatching(/^file_/),
    hash,
    session: 'test-session',
    bytes: bytes.length,
    type: _name === 'PNG' ? 'image/png' : 'image/jpeg',
  });
});

it('does not archive or acknowledge an upload when tracing fails', async () => {
  const files = await open(() => {
    throw new Error('trace unavailable');
  });
  await expect(files.put()).rejects.toThrow('trace unavailable');
  const hash = createHash('sha256').update(image).digest('hex');
  expect(existsSync(join(files.data, 'files', hash))).toBe(false);
});
