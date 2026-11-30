import { Record } from 'effect';
import type { RequestHook, RequestHost } from './define.ts';
import { getSha } from './hash.ts';
import type { PluginManifest } from './remote-plugin.ts';
import { type Binding, runRequest } from './requests.ts';

type RequestHandler = { plugin: string; digest: string; handle: RequestHook };
type HandlerTable = { handlers: ReadonlyMap<string, RequestHandler>; needs: ReadonlyMap<string, readonly string[]> };

export const makeHandlers = (
  plugins: readonly (Pick<PluginManifest, 'name' | 'needs' | 'handles'> & {
    hooks: Record.ReadonlyRecord<string, RequestHook>;
  })[]
): HandlerTable => {
  const handlers = new Map<string, RequestHandler>();
  for (const { name, hooks, handles = {} } of plugins)
    for (const [request, handle] of Record.toEntries(hooks)) {
      const known = handlers.get(request);
      if (known)
        throw new Error(`${request} takes one handler, but plugin ${known.plugin} and plugin ${name} both handle it`);
      if (!Object.hasOwn(handles, request)) throw new Error(`plugin ${name} hooks ${request} without its request`);
      handlers.set(request, { plugin: name, digest: handles[request]!, handle });
    }
  const needs = new Map<string, readonly string[]>();
  for (const { name, needs: wanted = {} } of plugins) {
    for (const { request, optional, digest } of Record.values(wanted)) {
      const handler = handlers.get(request);
      if (!handler && !optional) throw new Error(`plugin ${name} needs ${request}, which no listed plugin handles`);
      if (handler && handler.digest !== digest)
        throw new Error(`plugin ${name} needs ${request} with another schema than plugin ${handler.plugin} handles`);
    }
    needs.set(
      name,
      Record.values(wanted).flatMap(({ request }) => (handlers.has(request) ? [request] : []))
    );
  }
  return { handlers, needs };
};

export const makeDispatch = <O extends Omit<RequestHost, 'handled' | 'need' | keyof Binding>>(
  { handlers, needs }: HandlerTable,
  open: (plugin: string, binding: Binding) => O
) => {
  const host = (plugin: string, binding: Binding): O & RequestHost => {
    const subject = binding.subject && Object.freeze({ ...binding.subject });
    const handled = needs.get(plugin) ?? [];
    const self: O & RequestHost = {
      ...open(plugin, binding),
      ...binding,
      subject,
      handled,
      need: (request, payload, schema) => {
        const handler = handlers.get(request);
        if (!handled.includes(request) || !handler)
          return Promise.reject(
            new Error(
              `plugin ${plugin} calls ${request}, which ${handler ? 'it does not list in needs' : 'no listed plugin handles'}`
            )
          );
        return runRequest(
          `${request} from plugin ${plugin} to plugin ${handler.plugin}`,
          schema,
          'encode',
          payload,
          encoded => {
            const operation = getSha(JSON.stringify([binding.operation, request, encoded]));
            const next = { caller: plugin, subject, operation };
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
