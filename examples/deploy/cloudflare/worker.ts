import { Container, ContainerProxy, type OutboundHandlerContext } from '@cloudflare/containers';
import allowlist from '../../../infra/local/egress/allowlist';
import boxScript from './box.sh';
import { forwardToGateway } from '../gateway/forward.ts';
import { type Network, networks, getHostReach } from './gateway.ts';
import { makeToolRelay } from './tools.ts';

export { ContainerProxy };

type Env = {
  ENGINE: DurableObjectNamespace<Engine>;
  BOX: DurableObjectNamespace<Box>;
  DATA: R2Bucket;
  GATEWAY_URL: string;
  GATEWAY_HEADERS?: string;
  AGENTGRAPH_REPO: string;
  AGENTGRAPH_APP_ID: string;
  AGENTGRAPH_APP_KEY: string;
  AGENTGRAPH_PROXY_KEYS?: string;
  AGENTGRAPH_SESSION_ENV?: string;
  AGENTGRAPH_PROXY_URL?: string;
  AGENTGRAPH_LIVE_TOOLS?: string;
};

const egress = allowlist
  .split('\n')
  .filter(Boolean)
  .map(line => new RegExp(line));

const trusted = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' };

const frame = (code: number) => `\u0000agentgraph-exit ${code}\n`;

const gateway = (request: Request, env: Env) => forwardToGateway(request, env.GATEWAY_URL, env.GATEWAY_HEADERS);

const runBox = (request: Request, env: Env) => {
  const id = new URL(request.url).pathname.split('/')[1] ?? '';
  if (!/^[\w-]+$/.test(id)) return new Response('no box id', { status: 400 });
  return env.BOX.get(env.BOX.idFromName(id)).fetch(request);
};

const storeData = async (request: Request, env: Env) => {
  const key = new URL(request.url).pathname.slice(1);
  if (request.method === 'PUT') {
    const previous = await env.DATA.get(key);
    if (previous) await env.DATA.put(`${key}.previous`, previous.body);
    await env.DATA.put(key, request.body);
    return new Response(null, { status: 204 });
  }
  const object = await env.DATA.get(key);
  return object ? new Response(object.body) : new Response(null, { status: 404 });
};

const readKey = (request: Request, env: Env) => {
  const name = new URL(request.url).pathname.slice(1);
  const names = ['AGENTGRAPH_APP_KEY', 'AGENTGRAPH_PROXY_KEYS', ...(env.AGENTGRAPH_SESSION_ENV ?? '').split(/[\s,]+/)];
  const value = names.includes(name) ? (env as unknown as Record<string, unknown>)[name] : undefined;
  return typeof value === 'string' && value ? new Response(value) : new Response(null, { status: 404 });
};

export class Engine extends Container<Env> {
  sleepAfter = '10m';
  entrypoint = ['sh', 'examples/deploy/cloudflare/engine.sh'];
  enableInternet = false;
  interceptHttps = true;
  allowedHosts = [
    'github.com',
    'api.github.com',
    'codeload.github.com',
    'box.internal',
    'data.internal',
    'gateway.internal',
    'keys.internal',
  ];
  static {
    this.outboundByHost = {
      'box.internal': runBox,
      'data.internal': storeData,
      'gateway.internal': gateway,
      'keys.internal': readKey,
    };
  }

  async wake() {
    if (this.ctx.container?.running) return;
    await this.start({
      envVars: {
        AGENTGRAPH_REPO: this.env.AGENTGRAPH_REPO,
        AGENTGRAPH_APP_ID: this.env.AGENTGRAPH_APP_ID,
        AGENTGRAPH_SESSION_ENV: this.env.AGENTGRAPH_SESSION_ENV ?? '',
        ...(this.env.AGENTGRAPH_PROXY_URL && { AGENTGRAPH_PROXY_URL: this.env.AGENTGRAPH_PROXY_URL }),
      },
    });
  }

  override async onActivityExpired() {
    this.renewActivityTimeout();
  }
}

export class Box extends Container<Env> {
  sleepAfter = '30m';
  enableInternet = false;
  interceptHttps = true;
  entrypoint = ['sh', '-c', boxScript, 'box', 'start'];
  running = new Map<Network, number>();
  requests = 0;
  stopped = new Set<string>();
  launches = new Map<string, Promise<unknown>>();
  tools = makeToolRelay();
  static {
    this.outbound = async (request: Request, env: Env, ctx: OutboundHandlerContext) => {
      const host = new URL(request.url).hostname;
      const box = env.BOX.get(env.BOX.idFromString(ctx.containerId));
      if (/^tools-[\w-]+\.internal$/.test(host)) return box.forwardTools(request);
      const reach = await box.reach(host);
      if (reach === 'gateway') return gateway(request, env);
      if (reach === 'pass') return fetch(request);
      return new Response(`agentgraph: ${host} is not reachable from this command\n`, { status: 403 });
    };
  }

  forwardTools(request: Request) {
    return this.env.AGENTGRAPH_LIVE_TOOLS === 'relay-v1'
      ? this.tools.forward(request)
      : Promise.resolve(new Response(null, { status: 403 }));
  }

  reach(host: string) {
    return getHostReach(this.running, egress, host);
  }

  override async onActivityExpired() {
    if ([...this.running.values()].some(count => count > 0)) return this.renewActivityTimeout();
    if (!this.ctx.container?.running) return;
    const seen = this.requests;
    const dirty = await this.ctx.storage.get<string>('dirty');
    if (dirty && !(await this.keep(dirty).catch(() => false))) return this.renewActivityTimeout();
    if (this.requests !== seen) return this.renewActivityTimeout();
    await this.ctx.storage.delete('dirty');
    this.tools.clear();
    await this.destroy();
  }

  box(args: string[], options: ContainerExecOptions = {}) {
    return this.ctx.container!.exec(['/bin/sh', '-c', boxScript, 'box', ...args], {
      user: '0:0',
      ...options,
      env: { ...trusted, ...options.env },
    });
  }

  async keep(checkout: string) {
    const packed = await (await this.box(['keep'], { stderr: 'ignore' })).output();
    const size = Number(new TextDecoder().decode(packed.stdout));
    if (packed.exitCode !== 0 || !size) return false;
    const { readable, writable } = new FixedLengthStream(size);
    const cat = await this.ctx.container!.exec(['/bin/cat', '/tmp/agentgraph-kept.tgz'], { user: '0:0', env: trusted });
    await Promise.all([
      this.env.DATA.put(`kept/${checkout}.tgz`, readable),
      (cat.stdout as ReadableStream<Uint8Array>).pipeTo(writable),
    ]);
    return true;
  }

  override async fetch(request: Request) {
    this.requests++;
    const url = new URL(request.url);
    const op = url.pathname.split('/')[2] ?? '';
    if (request.method === 'DELETE' && !op) {
      this.tools.clear();
      await this.ctx.storage.delete('dirty');
      if (this.ctx.container?.running) await this.destroy();
      return new Response(null, { status: 204 });
    }
    const fresh = !this.ctx.container?.running;
    const headers: Record<string, string> = fresh ? { 'agentgraph-box-fresh': '1' } : {};
    if (op === 'init' && this.env.AGENTGRAPH_LIVE_TOOLS === 'relay-v1') headers['agentgraph-box-tools'] = 'relay-v1';
    try {
      if (fresh) {
        this.tools.clear();
        await this.ctx.storage.delete('dirty');
      }
      await this.start();
      this.renewActivityTimeout();
      if (op === 'relay') {
        if (fresh) return new Response(null, { status: 410, headers });
        if (this.env.AGENTGRAPH_LIVE_TOOLS !== 'relay-v1') return new Response(null, { status: 404 });
        return this.tools.control(request);
      }
      if (op === 'run') {
        if (fresh) return new Response(null, { headers });
        const network = url.searchParams.get('network');
        if (!networks.includes(network as Network)) return new Response(`unknown network ${network}`, { status: 400 });
        const { argv, secrets } = (await request.json()) as { argv: string[]; secrets: Record<string, string> };
        await this.ctx.storage.put('dirty', url.pathname.split('/')[1] ?? '');
        return await this.run(url.searchParams.get('id') ?? '', network as Network, argv, secrets, headers);
      }
      if (op === 'stop') {
        const id = url.searchParams.get('arg') ?? '';
        this.tools.close(id);
        this.stopped.add(id);
        await this.launches.get(id);
        await this.reap(id);
        return new Response(null, { status: 204, headers });
      }
      if (!['init', 'push', 'pull', 'put'].includes(op)) return new Response(`unknown op ${op}`, { status: 404 });
      const child = await this.box([op, ...url.searchParams.getAll('arg')], {
        ...(request.body && { stdin: request.body }),
        stderr: op === 'pull' ? 'ignore' : 'pipe',
      });
      if (op === 'pull') return new Response(child.stdout, { headers });
      const { exitCode, stdout, stderr } = await child.output();
      const text = new TextDecoder();
      return exitCode === 0
        ? new Response(null, { status: 204, headers })
        : new Response(text.decode(stdout) + text.decode(stderr), { status: 500, headers });
    } catch (error) {
      return new Response((error as Error).message, { status: 500, headers });
    }
  }

  async reap(id: string) {
    await (await this.box(['reap', id])).exitCode;
  }

  async run(id: string, network: Network, argv: string[], secrets: Record<string, string>, headers: HeadersInit) {
    if (this.stopped.delete(id)) {
      this.tools.close(id);
      return new Response(frame(137), { headers });
    }
    this.running.set(network, (this.running.get(network) ?? 0) + 1);
    const done = () => {
      this.tools.close(id);
      this.running.set(network, (this.running.get(network) ?? 1) - 1);
      this.launches.delete(id);
    };
    const started = this.box(['run', ...argv], {
      env: { ...secrets, AGENTGRAPH_RUN: id },
      stderr: 'combined',
    }).catch(error => {
      done();
      throw error;
    });
    this.launches.set(
      id,
      started.catch(() => undefined)
    );
    const child = await started;
    void child.exitCode
      .then(() => {
        this.tools.close(id);
        return this.reap(id);
      })
      .catch(() => undefined);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const pump = async () => {
      const writer = writable.getWriter();
      writer.closed.catch(() => {
        this.tools.close(id);
        return this.reap(id);
      });
      let last = 10;
      try {
        for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
          last = chunk.at(-1) ?? last;
          this.renewActivityTimeout();
          await writer.write(chunk);
        }
        const code = await child.exitCode;
        await this.reap(id);
        await writer.write(new TextEncoder().encode((last === 10 ? '' : '\n') + frame(code)));
        await writer.close();
      } catch (error) {
        await this.reap(id);
        await writer.abort(error).catch(() => undefined);
      } finally {
        done();
      }
    };
    this.ctx.waitUntil(pump());
    return new Response(readable, { headers });
  }
}

export default {
  async scheduled(_controller: ScheduledController, env: Env) {
    await env.ENGINE.get(env.ENGINE.idFromName('engine')).wake();
  },
} satisfies ExportedHandler<Env>;
