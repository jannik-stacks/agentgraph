import { request } from 'node:http';
import { Effect } from 'effect';
import { makeInfraError } from '../../exec.ts';
import type { Replay } from '../../sandbox.ts';

type Endpoint = Parameters<Replay['brief']>[0];
type Listed = { tools: { name: string; description?: string; inputSchema: unknown }[] };
type Called = { content: { text?: string }[]; isError?: boolean };

const send = <A>(endpoint: Endpoint, method: string, params: object) =>
  Effect.tryPromise({
    try: () =>
      new Promise<A>((resolve, reject) => {
        const url = new URL(endpoint.url);
        const outgoing = request({
          host: '127.0.0.1',
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            Host: url.host,
            Authorization: `Bearer ${endpoint.secret}`,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          signal: AbortSignal.timeout(60_000),
        });
        outgoing.once('error', reject);
        outgoing.once('response', incoming => {
          let text = '';
          incoming.on('data', chunk => (text += chunk.toString()));
          incoming.on('end', () => {
            if (incoming.statusCode !== 200) return reject(new Error(text || `HTTP ${incoming.statusCode}`));
            const { result, error } = JSON.parse(text);
            if (error) reject(new Error(error.message));
            else resolve(result);
          });
        });
        outgoing.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
      }),
    catch: e => makeInfraError(`tool endpoint ${method}: ${e instanceof Error ? e.message : String(e)}`),
  });

const findFinalBlock = (reply: string) => {
  const lines = reply.split('\n');
  let open: { fence: string; info: string; at: number } | undefined;
  let last: { from: number; to: number } | undefined;
  for (const [i, line] of lines.entries()) {
    if (!open) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*?)\r?$/.exec(line);
      if (m) open = { fence: m[1]!, info: m[2]!.trim(), at: i };
      else if (line.trim()) last = undefined;
      continue;
    }
    const m = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
    if (!m || m[1]![0] !== open.fence[0] || m[1]!.length < open.fence.length) continue;
    last = open.info === 'tools' ? { from: open.at, to: i } : undefined;
    open = undefined;
  }
  if (!last || open) return undefined;
  return {
    source: lines.slice(last.from + 1, last.to).join('\n'),
    reply: lines.slice(0, last.from).join('\n').trimEnd(),
  };
};

const readCalls = (source: string): { tool: string; input: Record<string, unknown> }[] | string => {
  try {
    const items: unknown = JSON.parse(source);
    if (!Array.isArray(items)) return 'tools block: a JSON array of tool calls';
    for (const item of items)
      if (typeof item?.tool !== 'string' || typeof item.input !== 'object' || item.input === null)
        return 'tools block: each call is { "tool": name, "input": { ... } }';
    return items;
  } catch (e) {
    return `tools block: ${(e as Error).message}`;
  }
};

export const makeBlockReplay = (): Replay => ({
  brief: endpoint =>
    Effect.map(send<Listed>(endpoint, 'tools/list', {}), ({ tools }) =>
      [
        'Your tools cannot be called directly in this sandbox. To call them, end your reply with a fenced tools block, with nothing after it, holding a JSON array of calls, each { "tool": name, "input": { ... } }. The engine makes the calls when the session ends and tells you on the next try which it refused.',
        ...tools.map(t => `- ${t.name}: ${t.description ?? ''} Input schema: ${JSON.stringify(t.inputSchema)}`),
      ].join('\n')
    ),
  take: (reply, endpoint) => {
    const found = findFinalBlock(reply);
    if (!found) return Effect.succeed({ refused: [], reply });
    const calls = readCalls(found.source);
    if (typeof calls === 'string') return Effect.succeed({ refused: [calls], reply: found.reply });
    return Effect.map(
      Effect.forEach(calls, ({ tool, input }) =>
        Effect.map(send<Called>(endpoint, 'tools/call', { name: tool, arguments: input }), r =>
          r.isError ? [`${tool}: ${r.content.map(c => c.text ?? '').join('\n')}`] : []
        )
      ),
      refused => ({ refused: refused.flat(), reply: found.reply })
    );
  },
});
