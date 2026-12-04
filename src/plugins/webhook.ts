import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Redacted, Result, Schema } from 'effect';
import { isSameSecret } from '../hash.ts';

const maxBytes = 1_048_576;

const Delivery = Schema.fromJsonString(
  Schema.Struct({
    sender: Schema.optional(Schema.Struct({ login: Schema.optional(Schema.String) })),
    repository: Schema.optional(Schema.Struct({ full_name: Schema.String })),
  })
);

const readBody = (req: IncomingMessage) =>
  new Promise<Buffer | undefined>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBytes) return void chunks.push(chunk);
      req.removeAllListeners('data').pause();
      resolve(undefined);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

const isSignedBody = (body: Buffer, signature: string, secret: Redacted.Redacted) =>
  isSameSecret(signature, `sha256=${createHmac('sha256', Redacted.value(secret)).update(body).digest('hex')}`);

const answer = (res: ServerResponse, status: number, body = '') =>
  void res.writeHead(status, status === 413 ? { connection: 'close' } : {}).end(body);

export const startGithubWebhook = async (
  {
    port,
    host = '127.0.0.1',
    secret,
    timeoutMs = 10_000,
  }: { port: number; host?: string | undefined; secret: Redacted.Redacted; timeoutMs?: number },
  {
    readInstances,
    log,
  }: { readInstances: () => Promise<readonly { name: string; repo: string }[]>; log: (line: string) => void },
  { poke, readAppLogin }: { poke: (instance: string) => void; readAppLogin: () => Promise<string> }
) => {
  const server = createServer(
    { headersTimeout: timeoutMs, requestTimeout: timeoutMs, connectionsCheckingInterval: timeoutMs / 10 },
    async (req, res) => {
      try {
        if (req.method === 'GET' && req.url === '/health') return answer(res, 200, 'ok');
        if (req.method !== 'POST' || req.url !== '/github') return answer(res, 404);
        if (Number(req.headers['content-length'] ?? 0) > maxBytes) return answer(res, 413);
        const body = await readBody(req);
        if (!body) return answer(res, 413);
        if (!isSignedBody(body, String(req.headers['x-hub-signature-256'] ?? ''), secret)) return answer(res, 401);
        const payload = Schema.decodeUnknownResult(Delivery)(body.toString('utf8'));
        if (Result.isFailure(payload)) throw new Error('the signed body is not a GitHub delivery');
        const { sender, repository } = payload.success;
        const repo = repository?.full_name.toLowerCase();
        const mine = (await readInstances()).filter(i => i.repo.toLowerCase() === repo);
        if (mine.length && sender?.login !== `${await readAppLogin()}[bot]`) mine.forEach(i => poke(i.name));
        answer(res, 202);
      } catch (e) {
        log(`webhook: ${String(e)}`);
        if (!res.headersSent) answer(res, 500);
      }
    }
  );
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  server.removeAllListeners('error').on('error', e => log(`webhook: ${e.message}`));
  return {
    port: (server.address() as { port: number }).port,
    stop: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};
