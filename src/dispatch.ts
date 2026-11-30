import { Predicate, Record } from 'effect';
import type { RequestHook, RequestHost } from './define.ts';
import { getSha } from './hash.ts';
import type { PluginDescription } from './serve.ts';
import { isRouted, SubjectReadData, SubjectWriteData, WriteSubject } from './subjects.ts';
import { type Binding, RunCommand, runRequest } from './requests.ts';

type RequestHandler = { plugin: string; request: string; digest: string; handle: RequestHook };
type HandlerTable = { handlers: ReadonlyMap<string, RequestHandler>; needs: ReadonlyMap<string, readonly string[]> };

export const makeHandlers = (
  plugins: readonly {
    name: string;
    needs?: typeof PluginDescription.Type.needs;
    handles: Record.ReadonlyRecord<string, { digest: string; hook: RequestHook }>;
  }[]
): HandlerTable => {
  const handlers = new Map<string, RequestHandler>();
  for (const { name, handles } of plugins)
    for (const [request, { digest, hook }] of Record.toEntries(handles)) {
      const key = isRouted(request) ? `${name}/${request}` : request;
      const known = handlers.get(key);
      if (known)
        throw new Error(`${request} takes one handler, but plugin ${known.plugin} and plugin ${name} both handle it`);
      handlers.set(key, { plugin: name, request, digest, handle: hook });
    }
  const needs = new Map<string, readonly string[]>();
  for (const { name, needs: wanted = {} } of plugins) {
    const handled: string[] = [];
    for (const { request, optional, digest } of Record.values(wanted)) {
      if ([RunCommand, SubjectReadData, SubjectWriteData].some(engine => engine._tag === request))
        throw new Error(`plugin ${name} needs ${request}; only the engine sends it`);
      const found = [...handlers.values()].filter(handler => handler.request === request);
      if (!found.length && !optional)
        throw new Error(`plugin ${name} needs ${request}, which no listed plugin handles`);
      const other = found.find(handler => handler.digest !== digest);
      if (other)
        throw new Error(`plugin ${name} needs ${request} with another schema than plugin ${other.plugin} handles`);
      if (found.length) handled.push(request);
    }
    needs.set(name, handled);
  }
  return { handlers, needs };
};

export const makeDispatch = <O extends Omit<RequestHost, 'handled' | 'need' | keyof Binding>>(
  { handlers, needs }: HandlerTable,
  open: (plugin: string, binding: Binding) => O
) => {
  const host = (plugin: string, binding: Binding & { signal?: AbortSignal }): O & RequestHost => {
    const subject = binding.subject && Object.freeze({ ...binding.subject });
    const allowed = new Set(plugin === 'engine' ? [...handlers.values()].map(h => h.request) : needs.get(plugin));
    const self: O & RequestHost = {
      ...open(plugin, binding),
      ...binding,
      subject,
      handled: [...allowed],
      need: (request, payload, schema, signal = self.signal) => {
        const handler = handlers.get(
          isRouted(request) ? `${subject?.plugin ?? self.tracker?.plugin}/${request}` : request
        );
        if (!allowed.has(request) || !handler)
          return Promise.reject(
            new Error(
              `plugin ${plugin} calls ${request}, which ${handler ? 'it does not list in needs' : 'no listed plugin handles'}`
            )
          );
        if (plugin !== 'engine' && request === WriteSubject._tag && Predicate.hasProperty(payload, 'checkout'))
          return Promise.reject(new Error(`plugin ${plugin} sends a checkout in ${request}; only the engine sends it`));
        return runRequest(
          `${request} from plugin ${plugin} to plugin ${handler.plugin}`,
          schema,
          'encode',
          payload,
          encoded => {
            const operation =
              plugin === 'engine' ? binding.operation : getSha(JSON.stringify([binding.operation, request, encoded]));
            const next = { caller: plugin, subject, operation, signal };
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
