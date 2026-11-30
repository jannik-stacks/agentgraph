import { Record } from 'effect';
import type { RequestHook, RequestHost } from './define.ts';
import { getSha } from './hash.ts';
import type { PluginManifest } from './remote-plugin.ts';
import { type Binding, runRequest } from './requests.ts';

type Handler = { plugin: string; digest: string; handle: RequestHook };
export type Handlers = ReadonlyMap<string, Handler>;

export const makeRouteKey = (plugin: string, request: string) => `${plugin}/${request}`;

export const makeHandlers = (
  plugins: readonly (Pick<PluginManifest, 'name' | 'needs' | 'handles'> & {
    hooks: Record.ReadonlyRecord<string, RequestHook>;
  })[],
  routed: ReadonlySet<string> = new Set()
): Handlers => {
  const handlers = new Map<string, Handler>();
  for (const { name, hooks, handles = {} } of plugins)
    for (const [request, handle] of Record.toEntries(hooks)) {
      const key = routed.has(request) ? makeRouteKey(name, request) : request;
      const known = handlers.get(key);
      if (known)
        throw new Error(`${request} takes one handler, but plugin ${known.plugin} and plugin ${name} both handle it`);
      if (!Object.hasOwn(handles, request)) throw new Error(`plugin ${name} hooks ${request} without its request`);
      handlers.set(key, { plugin: name, digest: handles[request]!, handle });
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
        const handler =
          handlers.get(request) ?? (binding.subject && handlers.get(makeRouteKey(binding.subject.plugin, request)));
        if (!handler)
          return Promise.reject(new Error(`plugin ${plugin} needs ${request}, which no listed plugin handles`));
        return runRequest(
          `${request} from plugin ${plugin} to plugin ${handler.plugin}`,
          schema,
          'encode',
          payload,
          encoded => {
            const operation = getSha(JSON.stringify([binding.operation, request, encoded]));
            const next = { caller: plugin, subject: binding.subject, operation };
            return handler.handle(
              encoded,
              handler.plugin === 'engine' ? { ...self, ...next } : host(handler.plugin, next)
            );
          }
        );
      },
    };
    return self;
  };
  return host;
};
