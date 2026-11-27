import { createHmac } from 'node:crypto';
import { request } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { Redacted } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { readPlugins, type WatchInstance } from '../src/plugin.ts';
import { github } from '../src/plugins/github.ts';
import { startGithubWebhook } from '../src/plugins/webhook.ts';
import { makeTestContext } from './kit.ts';

const secret = 'webhook-test-secret';
const sign = (body: string | Buffer, key = secret) => `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;

const writes: string[] = [];
const makeInstance = (name: string, repo: string): WatchInstance => ({
  name,
  repo,
  every: 5,
  files: { read: async () => undefined, write: async path => void writes.push(path) },
  readEvents: async () => [],
});

const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
});

const startWebhook = async ({ timeoutMs, failLogin = false }: { timeoutMs?: number; failLogin?: boolean } = {}) => {
  const pokes: string[] = [];
  const logs: string[] = [];
  const logins: number[] = [];
  const webhook = await startGithubWebhook(
    { port: 0, secret: Redacted.make(secret), ...(timeoutMs && { timeoutMs }) },
    {
      readInstances: () => [makeInstance('a', 'acme/app'), makeInstance('b', 'acme/other')],
      log: line => void logs.push(line),
    },
    {
      poke: name => void pokes.push(name),
      readAppLogin: async () => {
        logins.push(1);
        if (failLogin) throw new Error('GitHub is down');
        return 'agentgraph-acme';
      },
    }
  );
  stops.push(webhook.stop);
  return { ...webhook, pokes, logs, logins };
};

const send = (
  port: number,
  { method = 'POST', path = '/github', body = '', headers = {} as Record<string, string | number> } = {}
) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', method, path, headers }, res => {
      let text = '';
      res.on('data', chunk => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode!, text }));
    });
    req.on('error', reject);
    req.end(body);
  });

const delivery = (repo: string, sender = 'morgan') =>
  JSON.stringify({ repository: { full_name: repo }, sender: { login: sender } });

const sendRaw = (port: number, write: (socket: Socket) => void) =>
  new Promise<string>(resolve => {
    const socket = connect(port, '127.0.0.1', () => write(socket));
    let text = '';
    socket.on('error', () => {});
    socket.on('data', chunk => (text += chunk));
    socket.on('close', () => resolve(text));
  });

const post = (port: number, body: string, signature = sign(body)) =>
  send(port, { body, headers: { 'x-hub-signature-256': signature, 'content-type': 'application/json' } });

describe('github webhook', () => {
  it('answers only POST /github and GET /health', async () => {
    const { port, pokes } = await startWebhook();
    const body = delivery('acme/app');
    const tries: [string, string][] = [
      ['GET', '/health'],
      ['HEAD', '/health'],
      ['GET', '/github'],
      ['POST', '/health'],
      ['POST', '/github/'],
      ['POST', '/github?x=1'],
      ['POST', '//github'],
      ['POST', '/GITHUB'],
      ['POST', '/github/../github'],
      ['PUT', '/github'],
    ];
    const answers = await Promise.all(
      tries.map(([method, path]) =>
        send(port, {
          method,
          path,
          body: method === 'POST' ? body : '',
          headers: { 'x-hub-signature-256': sign(body) },
        })
      )
    );
    expect(answers.map(a => a.status)).toEqual([200, 404, 404, 404, 404, 404, 404, 404, 404, 404]);
    expect(answers[0]!.text).toBe('ok');
    expect(pokes).toEqual([]);
  });

  it('pokes the instance of the signed repo, case-blind, and writes nothing', async () => {
    const { port, pokes } = await startWebhook();
    expect((await post(port, delivery('Acme/App'))).status).toBe(202);
    expect([pokes, writes]).toEqual([['a'], []]);
  });

  it.each([
    ['no signature', undefined],
    ['a signature with another secret', sign(delivery('acme/app'), 'other')],
    ['a signature of another body', sign('{}')],
    ['a sha1 signature', `sha1=${createHmac('sha1', secret).update(delivery('acme/app')).digest('hex')}`],
    ['a bare digest', sign(delivery('acme/app')).slice(7)],
  ])('refuses %s with 401 and pokes nothing', async (_, signature) => {
    const { port, pokes, logs } = await startWebhook();
    const body = delivery('acme/app');
    const answer = await send(port, { body, headers: signature ? { 'x-hub-signature-256': signature } : {} });
    expect([answer.status, pokes, logs]).toEqual([401, [], []]);
  });

  it('checks the signature over the raw bytes before parsing', async () => {
    const { port, pokes } = await startWebhook();
    const body = Buffer.from(`{"repository":{"full_name":"acme/app"},"sender":{"login":"morgan"}}\n`);
    const reencoded = JSON.stringify(JSON.parse(body.toString('utf8')));
    const answer = await send(port, { body: reencoded, headers: { 'x-hub-signature-256': sign(body) } });
    expect([answer.status, pokes]).toEqual([401, []]);
  });

  it('ignores a signed delivery for an unknown repo or without a repo with 202', async () => {
    const { port, pokes, logins } = await startWebhook();
    const answers = await Promise.all([
      post(port, delivery('acme/stranger')),
      post(port, JSON.stringify({ zen: 'hi' })),
    ]);
    expect([answers.map(a => a.status), pokes, logins]).toEqual([[202, 202], [], []]);
  });

  it("skips deliveries sent by the App's own bot", async () => {
    const { port, pokes } = await startWebhook();
    expect((await post(port, delivery('acme/app', 'agentgraph-acme[bot]'))).status).toBe(202);
    expect(pokes).toEqual([]);
  });

  it('pokes again for a replayed delivery and leaves coalescing to the poll', async () => {
    const { port, pokes } = await startWebhook();
    const body = delivery('acme/app');
    await post(port, body);
    await post(port, body);
    expect(pokes).toEqual(['a', 'a']);
  });

  it('answers 413 to a Content-Length above 1 MiB without reading the body', async () => {
    const { port, pokes } = await startWebhook();
    const answer = await sendRaw(port, socket =>
      socket.write(
        `POST /github HTTP/1.1\r\nhost: x\r\ncontent-length: ${2 * 1_048_576}\r\nx-hub-signature-256: ${sign('')}\r\n\r\n`
      )
    );
    expect([answer.split('\r\n')[0], pokes]).toEqual(['HTTP/1.1 413 Payload Too Large', []]);
  });

  it('stops reading a chunked body that grows past 1 MiB and closes the connection', async () => {
    const { port, pokes } = await startWebhook();
    const chunk = Buffer.alloc(64 * 1024, 'a');
    const answer = await sendRaw(port, socket => {
      socket.write(
        `POST /github HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\nx-hub-signature-256: ${sign('')}\r\n\r\n`
      );
      for (let k = 0; k < 40; k++) socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
    });
    // UNEXPECTED: the client may see the reset before the 413, since the server closes with the rest unread
    expect([['', 'HTTP/1.1 413 Payload Too Large'].includes(answer.split('\r\n')[0]!), pokes]).toEqual([true, []]);
  });

  it('answers 500 to a signed body that is not JSON, keeps the payload out of the log and keeps serving', async () => {
    const { port, pokes, logs } = await startWebhook();
    const body = 'not json PAYLOAD-TEXT';
    expect((await post(port, body)).status).toBe(500);
    expect((await send(port, { method: 'GET', path: '/health' })).status).toBe(200);
    expect([pokes, logs]).toEqual([[], ['webhook: Error: the signed body is not a GitHub delivery']]);
  });

  it('answers 500 when the App login cannot be read, without the secret or signature in the log', async () => {
    const { port, pokes, logs } = await startWebhook({ failLogin: true });
    const body = delivery('acme/app');
    expect((await post(port, body)).status).toBe(500);
    expect([pokes, logs]).toEqual([[], ['webhook: Error: GitHub is down']]);
    expect(logs.join('\n')).not.toContain(sign(body).slice(7));
  });

  it('closes a request whose body is too slow', async () => {
    const { port, pokes } = await startWebhook({ timeoutMs: 200 });
    const closed = await sendRaw(port, socket =>
      socket.write(`POST /github HTTP/1.1\r\nhost: x\r\ncontent-length: 100\r\n\r\n{`)
    );
    expect([closed.split('\r\n')[0], pokes]).toEqual(['HTTP/1.1 408 Request Timeout', []]);
  });

  it('holds at most 32 connections', async () => {
    const { port } = await startWebhook();
    const open = (): Promise<Socket> =>
      new Promise(resolve => {
        const socket = connect(port, '127.0.0.1', () => resolve(socket));
        socket.on('error', () => {});
      });
    const sockets = await Promise.all(Array.from({ length: 32 }, open));
    const extra = await open();
    const dropped = await new Promise(resolve => extra.on('close', () => resolve(true)));
    sockets.forEach(s => s.destroy());
    expect(dropped).toBe(true);
  });
});

describe('github watch', () => {
  const watchContext = (settings: { listen?: { port: number } }, env: Record<string, string>) => ({
    ...makeTestContext(settings),
    env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, Redacted.make(v)])),
    readInstances: () => [],
    deliver: async () => ({ added: 0, dropped: 0 }),
  });
  const env = { AGENTGRAPH_APP_ID: '1', AGENTGRAPH_APP_KEY: 'key', AGENTGRAPH_APP_WEBHOOK_SECRET: secret };

  it('takes listen from host settings only', async () => {
    const listed = { github: { listen: { port: 5188 } } };
    await expect(readPlugins(undefined, {}, { builtins: [github], origin: 'repo', listed })).rejects.toThrow(
      'plugins.github: a repo graph cannot set github'
    );
    await expect(readPlugins(undefined, listed, { builtins: [github], origin: 'host' })).resolves.toBeDefined();
  });

  it('polls without a listener when listen is unset', async () => {
    const stop = await github.watch!(watchContext({}, {}));
    await stop();
  });

  it('fails to start a listener without the webhook secret', async () => {
    await expect(
      github.watch!(watchContext({ listen: { port: 0 } }, { AGENTGRAPH_APP_ID: '1', AGENTGRAPH_APP_KEY: 'key' }))
    ).rejects.toThrow(
      'plugins.github.listen needs AGENTGRAPH_APP_ID, AGENTGRAPH_APP_KEY and AGENTGRAPH_APP_WEBHOOK_SECRET'
    );
  });

  it('fails to start when the port is taken', async () => {
    const taken = createServer();
    await new Promise<void>(resolve => taken.listen(0, '127.0.0.1', resolve));
    stops.push(() => new Promise(resolve => taken.close(resolve)));
    const port = (taken.address() as { port: number }).port;
    await expect(github.watch!(watchContext({ listen: { port } }, env))).rejects.toThrow('EADDRINUSE');
  });
});
