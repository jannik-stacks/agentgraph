import { Effect, Layer, Redacted } from 'effect';
import { ensureDockerHost, dockerRunner } from './runners/docker.ts';
import { makePlugin } from '../plugin.ts';
import { boxRunner } from './runners/remote.ts';
import { Runner, SandboxError } from '../sandbox.ts';

export const local = makePlugin({
  name: 'local',
  runner: host => dockerRunner(host).pipe(Layer.provide(Layer.effectDiscard(ensureDockerHost(host)))),
});

const isSafeBoxUrl = (url: string) => {
  const { protocol, hostname } = URL.canParse(url) ? new URL(url) : { protocol: '', hostname: '' };
  return protocol === 'https:' || (protocol === 'http:' && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname));
};

const refuse = (detail: string) => Layer.effect(Runner, Effect.fail(new SandboxError({ reason: 'infra', detail })));

export const box = makePlugin({
  name: 'box',
  env: ['AGENTGRAPH_SANDBOX_URL'],
  runner: ({ env, data }) => {
    const url = env.AGENTGRAPH_SANDBOX_URL && Redacted.value(env.AGENTGRAPH_SANDBOX_URL);
    if (!url) return refuse('the box runner needs AGENTGRAPH_SANDBOX_URL');
    if (!isSafeBoxUrl(url))
      return refuse(
        'AGENTGRAPH_SANDBOX_URL must start with https://, or http:// only for localhost, 127.0.0.1 or [::1]; commands send their secrets to it'
      );
    return boxRunner({ url, data });
  },
});
