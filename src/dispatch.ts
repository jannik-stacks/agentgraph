import { Predicate, Record } from 'effect';
import type { RequestHook, RequestHost } from './define.ts';
import { getSha } from './hash.ts';
import { CreateSubjects, isRouted, SettleSubject, WriteSubject } from './subjects.ts';
import { type Binding, type PluginRequest, readDigest, Refused, RunCommand, runRequest } from './requests.ts';

type Handles = Record.ReadonlyRecord<string, { digest: string; hook: RequestHook }>;
type RequestHandler = { plugin: string; request: string; digest: string; hook: RequestHook };
type HandlerTable = { handlers: ReadonlyMap<string, RequestHandler> };

let engineHandles: Handles = {};

export const defineEngine = (handles: Handles) => void (engineHandles = handles);

export const makeHandlers = (plugins: readonly { name: string; handles: Handles }[]): HandlerTable => {
  const handlers = new Map<string, RequestHandler>();
  for (const { name, handles } of plugins)
    for (const [request, { digest, hook }] of Record.toEntries(handles)) {
      const key = isRouted(request) ? `${name}/${request}` : request;
      const known = handlers.get(key);
      if (known)
        throw new Error(`${request} takes one handler, but plugin ${known.plugin} and plugin ${name} both handle it`);
      handlers.set(key, { plugin: name, request, digest, hook });
    }
  return { handlers };
};

export const makeDispatch = <O extends Omit<RequestHost, 'call' | 'send' | keyof Binding>>(
  { handlers }: HandlerTable,
  open: (plugin: string, binding: Binding) => O
) => {
  const host = (plugin: string, binding: Binding & { signal?: AbortSignal }): O & RequestHost => {
    const subject = binding.subject && Object.freeze({ ...binding.subject });
    const send = (tag: string, digest: string, input: unknown, request?: PluginRequest, signal = self.signal) => {
      const own = engineHandles[tag];
      const handler = own
        ? { plugin: 'engine', ...own }
        : handlers.get(isRouted(tag) ? `${subject?.plugin ?? self.tracker?.plugin}/${tag}` : tag);
      const why =
        plugin !== 'engine' &&
        (tag === RunCommand._tag ||
          tag === SettleSubject._tag ||
          tag === CreateSubjects._tag ||
          (tag === WriteSubject._tag && Predicate.hasProperty(input, 'checkout')))
          ? '; only the engine sends it'
          : !handler
            ? ', which no plugin handles'
            : handler.digest !== digest
              ? ` with another schema than plugin ${handler.plugin} handles`
              : undefined;
      if (!handler || why) return Promise.reject(new Refused({ reason: `plugin ${plugin} calls ${tag}${why}` }));
      return runRequest(
        `${tag} from plugin ${plugin} to plugin ${handler.plugin}`,
        request,
        'encode',
        input,
        encoded => {
          const operation =
            plugin === 'engine' ? binding.operation : getSha(JSON.stringify([binding.operation, tag, encoded]));
          const next = { caller: plugin, subject, operation, signal };
          return handler.hook(encoded, handler.plugin === 'engine' ? { ...self, ...next } : host(handler.plugin, next));
        }
      );
    };
    const self: O & RequestHost = {
      ...open(plugin, binding),
      ...binding,
      subject,
      send: (tag, digest, input, signal) => send(tag, digest, input, undefined, signal),
      call: ((request, input) => send(request._tag, readDigest(request), input, request)) as RequestHost['call'],
    };
    return self;
  };
  return host;
};
