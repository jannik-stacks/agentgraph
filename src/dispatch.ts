import { Record, Schema } from 'effect';
import type { RequestHook, RequestHost } from './define.ts';
import { getSha } from './hash.ts';
import type { PluginManifest } from './remote-plugin.ts';
import { type Binding, runCodec, readRequest, type PluginRequest, RequestFailure } from './requests.ts';

type Handler = { plugin: string; digest: string; handle: RequestHook };
export type Handlers = ReadonlyMap<string, Handler>;

export const makeHandlers = (
  plugins: readonly (Pick<PluginManifest, 'name' | 'needs' | 'handles'> & {
    hooks: Record.ReadonlyRecord<string, RequestHook>;
  })[]
): Handlers => {
  const handlers = new Map<string, Handler>();
  for (const { name, hooks, handles = {} } of plugins)
    for (const [request, handle] of Record.toEntries(hooks)) {
      const known = handlers.get(request);
      if (known)
        throw new Error(`${request} takes one handler, but plugin ${known.plugin} and plugin ${name} both handle it`);
      if (!Object.hasOwn(handles, request)) throw new Error(`plugin ${name} hooks ${request} without its request`);
      handlers.set(request, { plugin: name, digest: handles[request]!, handle });
    }
  for (const { name, needs = {} } of plugins)
    for (const { request, optional, digest } of Record.values(needs)) {
      const handler = handlers.get(request);
      if (!handler && !optional) throw new Error(`plugin ${name} needs ${request}, which no listed plugin handles`);
      if (handler && handler.digest !== digest)
        throw new Error(`plugin ${name} needs ${request} with another schema than plugin ${handler.plugin} handles`);
    }
  return handlers;
};

export const runRequest = async (
  where: string,
  schema: PluginRequest | undefined,
  payload: unknown,
  send: (encoded: unknown) => Promise<unknown>
) => {
  if (!schema) return send(payload);
  const shape = readRequest(schema);
  const result = await send(runCodec(where, 'payload', shape.payload, 'encode', payload)).catch((thrown: unknown) => {
    if (thrown instanceof RequestFailure) throw runCodec(where, 'error', shape.error, 'decode', thrown.failure);
    if (Schema.is(shape.error)(thrown)) throw thrown;
    throw new Error(`${where} threw outside its error schema: ${String(thrown)}`, { cause: thrown });
  });
  return runCodec(where, 'result', shape.success, 'decode', result);
};

export const makeDispatch = <O extends Omit<RequestHost, 'handled' | 'need' | keyof Binding>>(
  handlers: Handlers,
  open: (plugin: string, binding: Binding) => O
) => {
  const handled = [...handlers.keys()];
  const host = (plugin: string, binding: Binding): O & RequestHost => {
    const self: O & RequestHost = {
      ...open(plugin, binding),
      ...binding,
      handled,
      need: (request, payload, schema) => {
        const handler = handlers.get(request);
        if (!handler)
          return Promise.reject(new Error(`plugin ${plugin} needs ${request}, which no listed plugin handles`));
        return runRequest(`${request} from plugin ${plugin} to plugin ${handler.plugin}`, schema, payload, encoded => {
          const operation = getSha(JSON.stringify([binding.operation, request, encoded]));
          const next = { caller: plugin, subject: binding.subject, operation };
          return handler.handle(
            encoded,
            handler.plugin === 'engine' ? { ...self, ...next } : host(handler.plugin, next)
          );
        });
      },
    };
    return self;
  };
  return host;
};
