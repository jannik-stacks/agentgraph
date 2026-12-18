import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Effect, Layer, Stream } from 'effect';
import { Session } from '../../src/session.ts';
import { type SessionEvent, type SessionSpec, SessionStop } from '../../src/schemas.ts';
import { readLocalHttp } from './http.ts';

const written = (dir: string, event: SessionEvent) =>
  event.type === 'tool' && event.name === 'write'
    ? Effect.promise(async () => {
        const { path, content } = event.input as { path: string; content: string };
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), content);
      })
    : Effect.void;

const callTools = async (mcp: SessionSpec['mcp'], final: string): Promise<SessionEvent[]> => {
  const block = /```tools\n([\s\S]*?)\n```/.exec(final)?.[1];
  if (!block || !mcp) return [];
  const client = new Client({ name: 'agentgraph-test-session', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcp.url), {
      fetch: readLocalHttp,
      requestInit: { headers: { Authorization: `Bearer ${mcp.secret}` } },
    }) as Parameters<Client['connect']>[0]
  );
  try {
    const listed = (await client.listTools()).tools.map(t => t.name);
    const refused: SessionEvent[] = [];
    for (const { tool, input } of JSON.parse(block) as { tool: string; input: Record<string, unknown> }[]) {
      const name = listed.find(n => n === tool || n.endsWith(`_${tool}`)) ?? tool;
      const r = (await client.callTool({ name, arguments: input })) as {
        isError?: boolean;
        content: { text?: string }[];
      };
      if (r.isError) refused.push({ type: 'text', text: `${tool} refused: ${r.content.map(c => c.text).join(' ')}` });
    }
    return refused;
  } finally {
    await client.close();
  }
};

export const replaySession = (turns: SessionEvent[][]): Layer.Layer<Session> =>
  Layer.sync(Session, () => {
    let next = 0;
    return {
      open: spec => {
        const events = turns[next++];
        if (!events) return Stream.fail(new SessionStop({ reason: 'provider', detail: 'no scripted session left' }));
        const last = events.findLast(e => e.type === 'text');
        const end: SessionEvent[] = events.some(e => e.type === 'end')
          ? []
          : [{ type: 'end', final: last?.type === 'text' ? last.text : '', ended: 'stop', exit: 0 }];
        return Stream.fromIterable([...events, ...end]).pipe(
          Stream.tap(event => written(spec.dir, event)),
          Stream.flatMap(event =>
            event.type === 'end'
              ? Stream.fromEffect(Effect.promise(() => callTools(spec.mcp, event.final))).pipe(
                  Stream.flatMap(refused =>
                    Stream.fromIterable([
                      ...refused,
                      { ...event, final: event.final.replace(/\n*```tools\n[\s\S]*?\n```/, '') },
                    ])
                  )
                )
              : Stream.make(event)
          )
        );
      },
    };
  });
