const limit = 65_536;
const bytes = (text: string) => new TextEncoder().encode(text).length;
const fail = (status: number) => new Response(null, { status });

const read = async (request: Request, maximum = limit) => {
  const reader = request.body?.getReader();
  if (!reader) return '';
  let expired = false;
  const cancel = () => {
    expired = true;
    void reader.cancel().catch(() => undefined);
  };
  const timer = setTimeout(cancel, 30_000);
  request.signal.addEventListener('abort', cancel, { once: true });
  if (request.signal.aborted) cancel();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maximum) return undefined;
      chunks.push(value);
    }
    if (expired || request.signal.aborted) throw new Error('tool body read interrupted');
    const body = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', cancel);
    void reader.cancel().catch(() => undefined);
  }
};

type ToolRelayCommand = {
  url: string;
  client: string;
  pump: string;
  timer?: ReturnType<typeof setTimeout>;
  busy: boolean;
  closed: boolean;
  last?: string;
  pending?: {
    id: string;
    body: string;
    headers: Record<string, string>;
    claimed: boolean;
    finish: (response: Response) => void;
  };
};

export const makeToolRelay = () => {
  const commands = new Map<string, ToolRelayCommand>();
  const drop = (id: string, status = 410) => {
    const command = commands.get(id);
    if (!command) return;
    commands.delete(id);
    clearTimeout(command.timer);
    command.pending?.finish(fail(status));
  };
  const close = (id: string) => {
    const command = commands.get(id);
    if (!command) return;
    command.closed = true;
    command.pending?.finish(fail(410));
    clearTimeout(command.timer);
    command.timer = setTimeout(() => drop(id), 30_000);
  };
  const renew = (id: string, command: ToolRelayCommand) => {
    clearTimeout(command.timer);
    command.timer = setTimeout(() => drop(id, 504), 30_000);
  };
  return {
    close,
    clear: () => {
      for (const id of commands.keys()) drop(id);
    },
    control: async (request: Request) => {
      const id = new URL(request.url).searchParams.get('id') ?? '';
      if (!/^[\w-]{16,128}$/.test(id)) return fail(400);
      if (request.method === 'PUT') {
        if (commands.has(id)) return fail(409);
        if (commands.size >= 32) return fail(429);
        const text = await read(request, limit * 7);
        if (text === undefined) return fail(413);
        try {
          const value = JSON.parse(text) as { url?: unknown; client?: unknown; pump?: unknown };
          if (
            typeof value?.url !== 'string' ||
            Object.keys(value).some(key => !['url', 'client', 'pump'].includes(key)) ||
            typeof value.client !== 'string' ||
            typeof value.pump !== 'string' ||
            !/^[\w-]{32,128}$/.test(value.client) ||
            !/^[\w-]{32,128}$/.test(value.pump) ||
            value.client === value.pump ||
            request.headers.get('authorization') !== `Bearer ${value.pump}`
          )
            return fail(400);
          const url = new URL(value.url);
          if (
            url.protocol !== 'http:' ||
            !/^tools-[\w-]+\.internal$/.test(url.hostname) ||
            url.username ||
            url.password ||
            url.hash ||
            url.search ||
            url.pathname === '/'
          )
            return fail(400);
          if (commands.has(id)) return fail(409);
          if (commands.size >= 32) return fail(429);
          if ([...commands.values()].some(command => command.client === value.client || command.pump === value.pump))
            return fail(409);
          const command: ToolRelayCommand = {
            url: value.url,
            client: value.client,
            pump: value.pump,
            busy: false,
            closed: false,
          };
          commands.set(id, command);
          renew(id, command);
          return fail(204);
        } catch {
          return fail(400);
        }
      }
      const command = commands.get(id);
      if (!command) return fail(410);
      if (request.headers.get('authorization') !== `Bearer ${command.pump}`) return fail(401);
      if (request.method === 'DELETE') {
        drop(id);
        return fail(204);
      }
      if (command.closed) return fail(request.method === 'GET' ? 204 : 410);
      renew(id, command);
      if (request.method === 'GET') {
        const pending = command.pending;
        if (!pending || pending.claimed) return fail(204);
        pending.claimed = true;
        return Response.json({ id: pending.id, body: pending.body, headers: pending.headers });
      }
      if (request.method !== 'POST') return fail(405);
      const text = await read(request, limit * 7);
      if (text === undefined) return fail(413);
      try {
        const value = JSON.parse(text) as { id?: unknown; status?: unknown; type?: unknown; body?: unknown };
        if (
          typeof value?.id !== 'string' ||
          Object.keys(value).some(key => !['id', 'status', 'type', 'body'].includes(key)) ||
          typeof value.status !== 'number' ||
          !Number.isInteger(value.status) ||
          value.status < 200 ||
          value.status > 599 ||
          typeof value.type !== 'string' ||
          value.type.length > 256 ||
          typeof value.body !== 'string'
        )
          return fail(400);
        if (bytes(value.body) > limit) return fail(413);
        if (commands.get(id) !== command) return fail(410);
        if (value.id === command.last) return fail(204);
        const pending = command.pending;
        if (!pending || !pending.claimed || pending.id !== value.id) return fail(409);
        const response = new Response(value.body || null, {
          status: value.status,
          headers: { 'content-type': value.type },
        });
        command.last = value.id;
        pending.finish(response);
        return fail(204);
      } catch {
        return fail(400);
      }
    },
    forward: async (request: Request) => {
      if (request.method !== 'POST') return fail(405);
      const authorization = request.headers.get('authorization');
      const found = [...commands].find(
        ([, command]) => !command.closed && command.url === request.url && authorization === `Bearer ${command.client}`
      );
      if (!found) return fail(401);
      const [id, command] = found;
      if (command.busy) return fail(429);
      command.busy = true;
      try {
        const text = await read(request);
        if (text === undefined) return fail(413);
        if (commands.get(id) !== command || command.closed || request.signal.aborted) return fail(410);
        return await new Promise<Response>(resolve => {
          const timer = setTimeout(() => drop(id, 504), 30_000);
          const abort = () => close(id);
          const finish = (response: Response) => {
            clearTimeout(timer);
            request.signal.removeEventListener('abort', abort);
            delete command.pending;
            resolve(response);
          };
          command.pending = {
            id: crypto.randomUUID(),
            body: text,
            headers: {
              'content-type': request.headers.get('content-type') ?? 'application/json',
              accept: request.headers.get('accept') ?? 'application/json, text/event-stream',
            },
            claimed: false,
            finish,
          };
          request.signal.addEventListener('abort', abort, { once: true });
        });
      } catch {
        close(id);
        return fail(400);
      } finally {
        command.busy = false;
      }
    },
  };
};
