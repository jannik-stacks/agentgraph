import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { formatRedactedText } from './context.ts';
import { isRecord } from './meta.ts';
import type { RequestHost } from './define.ts';
import type { readPlugins } from './plugin.ts';
import type { CallTool } from './requests.ts';
import type { Rpc } from 'effect/rpc';
import { type SessionEvent } from './schemas.ts';

export const readRequestBody = async (request: AsyncIterable<Buffer>, limit = 65_536) => {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
};

const getFamily = (ip: string) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4');

const track = <T>(set: Set<Promise<unknown>>, pending: Promise<T>) => {
  set.add(pending);
  void pending.finally(() => set.delete(pending)).catch(() => {});
  return pending;
};

const magicBytes = [
  ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
  ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
] as const;

const makeFiles = (
  trace: (event: Extract<SessionEvent, { type: 'tool' }>) => void | Promise<void>,
  { save, session }: { save: (bytes: Uint8Array, signal: AbortSignal) => Promise<string>; session: string }
) => {
  const note = (action: 'put' | 'read', input: Record<string, unknown>) =>
    trace({ type: 'tool', id: randomUUID(), name: `file_${action}`, input: { ...input, session }, ok: true });
  const files = new Map<string, Awaited<ReturnType<NonNullable<RequestHost['readFile']>>> & { hash: string }>();
  let pending = 0;
  let total = 0;
  let received = 0;
  let closed = false;
  const held = new Set<string>();
  const ensureOpen = (signal: AbortSignal, message = 'File upload: session closed') => {
    signal.throwIfAborted();
    if (closed) throw new Error(message);
  };
  const prepare = async (ref: string, signal: AbortSignal) => {
    try {
      signal.throwIfAborted();
      const file = files.get(ref);
      if (closed || !file || held.has(ref)) throw new Error('unknown, expired or outside this session');
      held.add(ref);
      const discard = () => {
        held.delete(ref);
        if (files.delete(ref)) total -= file.bytes.length;
      };
      return {
        type: file.type,
        bytes: new Uint8Array(file.bytes),
        discard,
        received: async () => {
          ensureOpen(signal, 'session closed');
          await note('read', { ref, bytes: file.bytes.length, type: file.type, hash: file.hash });
          ensureOpen(signal, 'session closed');
          discard();
        },
      };
    } catch (error) {
      throw new Error(`File ${ref}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };
  return {
    prepare,
    read: async (ref: string, signal: AbortSignal) => {
      const file = await prepare(ref, signal);
      try {
        await file.received();
        return { bytes: file.bytes, type: file.type };
      } catch (error) {
        file.discard();
        throw new Error(`File ${ref}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    },
    put: async (source: AsyncIterable<Uint8Array>, signal: AbortSignal) => {
      ensureOpen(signal);
      if (pending >= 2) throw new Error('File upload: concurrent upload limit reached');
      if (files.size + pending >= 32) throw new Error('File upload: held file count limit reached');
      pending++;
      try {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of source) {
          signal.throwIfAborted();
          size += chunk.length;
          received += chunk.length;
          if (size > 10 * 1024 * 1024) throw new Error('File upload: exceeds 10 MiB');
          if (received > 256 * 1024 * 1024) throw new Error('File upload: session input byte limit reached');
          chunks.push(new Uint8Array(chunk));
        }
        ensureOpen(signal);
        const bytes = Buffer.concat(chunks);
        const type = magicBytes.find(([, magic]) => bytes.subarray(0, magic.length).equals(magic))?.[0];
        if (!type) throw new Error('File upload: expected PNG or JPEG magic bytes');
        if (total + size > 64 * 1024 * 1024) throw new Error('File upload: held byte limit reached');
        const ref = `file_${randomBytes(32).toString('hex')}`;
        total += size;
        try {
          const hash = await save(bytes, signal);
          ensureOpen(signal);
          await note('put', { ref, bytes: size, type, hash });
          ensureOpen(signal);
          files.set(ref, { bytes, type, hash });
          return ref;
        } catch (error) {
          if (!closed) total -= size;
          throw error;
        }
      } finally {
        pending--;
      }
    },
    close: () => {
      closed = true;
      files.clear();
      held.clear();
      total = 0;
    },
  };
};

export const startTools = async (
  tools: Awaited<ReturnType<typeof readPlugins>>['tools'],
  context: {
    run?: Pick<Rpc.Payload<typeof CallTool>, 'id' | 'instance' | 'attempt'>;
    open: (plugin: string, operation: string, signal: AbortSignal) => RequestHost;
  },
  trace: Parameters<typeof makeFiles>[0],
  storage: Parameters<typeof makeFiles>[1],
  route = { host: '127.0.0.1', subnet: '127.0.0.0/8' },
  hidden: readonly string[] = [],
  timeout = 30_000
) => {
  const wildcards = new BlockList();
  wildcards.addAddress('0.0.0.0');
  wildcards.addAddress('::', 'ipv6');
  if (!isIP(route.host) || wildcards.check(route.host, getFamily(route.host)))
    throw new Error('tools need a specific IP listen address');
  const secret = randomBytes(32).toString('hex');
  const bearer = Buffer.from(`Bearer ${secret}`);
  const id = randomUUID();
  const path = `/${id}`;
  const controllers = new Set<AbortController>();
  const running = new Set<Promise<unknown>>();
  const calls = new Set<Promise<unknown>>();
  const files = makeFiles(trace, storage);
  const peers = new BlockList();
  const [address, prefix] = route.subnet.split('/');
  peers.addSubnet(address!, Number(prefix), getFamily(address!));
  const known = [
    secret,
    ...hidden,
    ...Object.entries(process.env)
      .filter(([name, value]) => /key|token|secret|password/i.test(name) && (value?.length ?? 0) >= 8)
      .map(([, value]) => value!),
  ];
  const clean = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (_key, part) => {
        if (typeof part === 'string') return formatRedactedText(part, known);
        if (isRecord(part))
          return Object.fromEntries(
            Object.entries(part).map(([key, entry]) => [formatRedactedText(key, known), entry])
          );
        return part;
      })
    );
  const schemas = Object.fromEntries(
    Object.entries(tools).map(([name, entry]) => {
      const schema = clean(entry.input);
      if (Buffer.byteLength(JSON.stringify(schema)) > 16_384) throw new Error('tool schema exceeds 16384 bytes');
      return [name, schema];
    })
  );
  const named = new Map(Object.keys(tools).map(name => [name.replace('.', '_'), name]));
  let origin = '';
  const server = createServer(async (request, response) => {
    const peer = request.socket.remoteAddress ?? '';
    if (
      !isIP(peer) ||
      !peers.check(peer, getFamily(peer)) ||
      request.headers.host !== new URL(origin).host ||
      (request.headers.origin !== undefined && request.headers.origin !== origin)
    )
      return void response.writeHead(403).end();
    if (request.url !== path && request.url !== `${path}/files`) return void response.writeHead(404).end();
    const authorization = Buffer.from(request.headers.authorization ?? '');
    if (authorization.length !== bearer.length || !timingSafeEqual(authorization, bearer))
      return void response.writeHead(401).end();
    if (request.method !== 'POST') return void response.writeHead(405).end();
    if (controllers.size >= 4) return void response.writeHead(429).end();
    const controller = new AbortController();
    controllers.add(controller);
    let received = false;
    const release = (reason?: string) => {
      clearTimeout(timer);
      controllers.delete(controller);
      if (reason) controller.abort(new Error(reason));
    };
    const timer = setTimeout(() => {
      controller.abort(new Error('tool request timed out'));
      if (!received) {
        response.writeHead(408).end();
        request.destroy();
      }
    }, timeout);
    if (request.url === `${path}/files`) {
      response.once('close', () => {
        release('file request closed');
        request.destroy();
      });
      const pending = (async () => {
        try {
          const ref = await files.put(request.iterator({ destroyOnReturn: false }), controller.signal);
          received = true;
          response.writeHead(201, { 'Content-Type': 'text/plain' }).end(ref);
        } catch (error) {
          if (!response.headersSent)
            response
              .writeHead(400, { 'Content-Type': 'text/plain' })
              .end(formatRedactedText(error instanceof Error ? error.message : String(error), known));
        } finally {
          release();
        }
      })();
      await track(calls, pending);
      return;
    }
    const mcp = new Server({ name: 'agentgraph-tools', version: '1.0.0' }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    response.once('close', () => {
      release('tool request closed');
      void mcp.close();
    });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...named].map(([shown, name]) => ({
        name: shown,
        description: formatRedactedText(tools[name]!.description, known).slice(0, 2048),
        inputSchema: schemas[name] as { type: 'object' },
      })),
    }));
    const call = async (request: CallToolRequest) => {
      const { name: shown, arguments: input = {} } = request.params;
      const name = named.get(shown) ?? shown;
      const call = randomUUID();
      const started = Date.now();
      let output: string;
      let ok = false;
      try {
        if (!Object.hasOwn(tools, name)) throw new Error(`unknown tool ${name}`);
        if (running.size >= 4) throw new Error('tool concurrency limit reached');
        controller.signal.throwIfAborted();
        const entry = tools[name]!;
        const execution = Promise.resolve().then(() => {
          if (!context.run) throw new Error(`${name} needs a run`);
          return entry.call(
            { ...context.run, session: storage.session, input },
            {
              ...context.open(entry.plugin, call, controller.signal),
              readFile: Object.assign((ref: string) => track(calls, files.read(ref, controller.signal)), {
                prepare: (ref: string) => track(calls, files.prepare(ref, controller.signal)),
              }),
            }
          );
        });
        const result = await Promise.race([
          track(running, execution),
          new Promise<never>((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
              once: true,
            });
          }),
        ]);
        output = typeof result === 'string' ? result : (JSON.stringify(result) ?? 'null');
        if (Buffer.byteLength(output) > 16_384) throw new Error('tool output exceeds 16384 bytes');
        output = formatRedactedText(output, known);
        if (Buffer.byteLength(output) > 16_384) throw new Error('tool output exceeds 16384 bytes');
        ok = true;
      } catch (error) {
        output = formatRedactedText(error instanceof Error ? error.message : String(error), known).slice(0, 2048);
      }
      let recorded: unknown = '[input omitted]';
      try {
        const text = JSON.stringify(clean(input));
        recorded = text.length > 2048 ? text.slice(0, 2048) : JSON.parse(text);
      } catch {
        output = 'tool input could not be recorded';
        ok = false;
      }
      try {
        await trace({
          type: 'tool',
          id: call,
          name: formatRedactedText(shown, known).slice(0, 128),
          input: recorded,
          output: output.slice(0, 2048),
          ok,
          ms: Date.now() - started,
        });
      } catch {
        output = 'tool trace could not be written';
        ok = false;
      }
      return { content: [{ type: 'text' as const, text: output }], isError: !ok };
    };
    mcp.setRequestHandler(CallToolRequestSchema, request => track(calls, call(request)));
    try {
      const text = await readRequestBody(request);
      if (text === undefined) return void response.writeHead(413).end();
      received = true;
      controller.signal.throwIfAborted();
      const body: unknown = JSON.parse(text);
      await mcp.connect(transport as Parameters<Server['connect']>[0]);
      await transport.handleRequest(request, response, body);
    } catch {
      if (!response.headersSent) response.writeHead(400).end();
    } finally {
      release();
    }
  });
  server.maxConnections = 8;
  server.headersTimeout = timeout;
  server.requestTimeout = timeout;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, route.host, resolve);
  });
  const bound = server.address();
  if (!bound || typeof bound === 'string') throw new Error('tools listener has no port');
  const url = `http://tools-${id}.internal:${bound.port}${path}`;
  origin = new URL(url).origin;
  return {
    url,
    secret,
    host: route.host,
    tools: [...named.keys()],
    close: async () => {
      files.close();
      const closed = new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      for (const controller of controllers) controller.abort(new Error('tool session closed'));
      server.closeAllConnections();
      await Promise.allSettled(calls);
      await closed;
    },
  };
};
