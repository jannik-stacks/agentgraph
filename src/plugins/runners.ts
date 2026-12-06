import { Effect, Redacted } from 'effect';
import { ensureDockerHost, makeDockerRunner } from './runners/docker.ts';
import { makeRemoteRunner } from './runners/remote.ts';
import { definePlugin } from '../define.ts';
import { makeInfraError } from '../exec.ts';

export const local = () =>
  definePlugin({
    name: 'local',
    runner: host => Effect.andThen(ensureDockerHost(host), makeDockerRunner(host)),
  });

export const box = () =>
  definePlugin({
    name: 'box',
    env: ['AGENTGRAPH_SANDBOX_URL'],
    runner: ({ env, data }) =>
      env.AGENTGRAPH_SANDBOX_URL
        ? makeRemoteRunner({ url: Redacted.value(env.AGENTGRAPH_SANDBOX_URL), data })
        : Effect.fail(makeInfraError('the box runner needs AGENTGRAPH_SANDBOX_URL')),
  });
