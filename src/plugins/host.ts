import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { Record, Redacted, Schema, Struct } from 'effect';
import type { RequestHost } from '../define.ts';
import type { PluginContext } from '../plugin.ts';
import { parseJson, readFileUnder, writeFileUnder } from '../read.ts';
import { runRequest } from '../requests.ts';
import { type DefinedPlugin, makeDescription, readHooks, readNeeds, whyUnserved } from './describe.ts';
import {
  CallContext,
  callHeader,
  contextHeader,
  startSocket,
  makeWireHandler,
  makeWireClient,
  pluginEnv,
} from '../serve.ts';

const decode = (schema: Schema.Codec<unknown, unknown>, value: unknown) =>
  Schema.decodeUnknownSync(schema)(value, { onExcessProperty: 'error' });

const serveGroup = async (modules: string[]) => {
  const { AGENTGRAPH_PLUGIN_SECRET: secret, AGENTGRAPH_PLUGIN_SOCKETS: sockets = process.cwd() } = process.env;
  for (const name of pluginEnv) delete process.env[name];
  if (!secret) throw new Error('set AGENTGRAPH_PLUGIN_SECRET; the plugin answers only requests that carry it');
  const [line] = await once(createInterface({ input: process.stdin }), 'line');
  const files: string[] = JSON.parse(String(line));
  const plugins: DefinedPlugin[] = await Promise.all(
    modules.map(async module => (await import(module.includes(':') ? module : pathToFileURL(module).href)).default)
  );
  const why = plugins.map(whyUnserved).find(Boolean);
  if (why) throw new Error(why);
  const needs = plugins.flatMap(plugin => Record.values(readNeeds(plugin)).map(need => [need.request, need] as const));
  const engine = await makeWireClient(join(sockets, 'engine.sock'), secret, Record.fromEntries(needs));
  const requests = plugins.flatMap((plugin, i) => {
    const schema = plugin.settingsSchema as Schema.Codec<unknown, unknown> | undefined;
    const listed = new Set(Record.values(readNeeds(plugin)).map(need => need.request));
    const openHost = (
      headers: Readonly<Record<string, string>>,
      signal: AbortSignal
    ): RequestHost & Pick<PluginContext<unknown>, 'files'> => {
      const context = parseJson(CallContext, headers[contextHeader] ?? '', `plugin ${plugin.name} call`);
      const call = { [callHeader]: headers[callHeader] ?? '' };
      return {
        ...Struct.pick(context, ['caller', 'operation', 'handled', 'key', 'repo', 'tracker']),
        subject: context.subject ?? undefined,
        files: {
          dir: files[i]!,
          read: path => readFileUnder(files[i]!, path),
          write: (path, text) => writeFileUnder(files[i]!, path, text),
        },
        log: line => console.error(`${plugin.name}: ${line}`),
        signal,
        settings: schema && context.settings !== undefined ? decode(schema, context.settings) : context.settings,
        env: Record.map(context.env, value => Redacted.make(value)),
        meta: { read: () => context.meta },
        claim: async (_at, _name, key) => context.claims[key],
        need: (request, payload, schema) =>
          listed.has(request)
            ? runRequest(`${request} from plugin ${plugin.name}`, schema, 'encode', payload, encoded =>
                engine.call(request, encoded, call, signal)
              )
            : Promise.reject(new Error(`plugin ${plugin.name} calls ${request}, which it does not list in needs`)),
      };
    };
    return Record.toEntries(readHooks(plugin)).map(
      ([tag, { stream, hook }]) =>
        [
          `${plugin.name}/${tag}`,
          {
            ...(stream && { stream }),
            run: (payload: unknown, headers: Readonly<Record<string, string>>, signal: AbortSignal) =>
              hook(payload, openHost(headers, signal)),
          },
        ] as const
    );
  });
  const handler = makeWireHandler(Record.fromEntries(requests));
  await startSocket(join(sockets, 'plugin.sock'), secret, request => handler.handler(request));
  process.stdout.write(`${JSON.stringify(plugins.map(makeDescription))}\n`);
  process.stdin.on('end', () => process.exit(0));
};

if (process.argv[1] === import.meta.filename) void serveGroup(process.argv.slice(2));
