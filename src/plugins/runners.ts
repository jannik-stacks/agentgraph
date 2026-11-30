import { Effect, Layer, Redacted } from 'effect';
import { ensureDockerHost, dockerRunner } from './runners/docker.ts';
import { boxRunner } from './runners/remote.ts';
import { makeRunnerPlugin } from './runners/serve.ts';
import { Runner } from '../sandbox.ts';
import { SandboxError } from '../types.ts';

export const local = () =>
  makeRunnerPlugin({
    name: 'local',
    runner: host => dockerRunner(host).pipe(Layer.provide(Layer.effectDiscard(ensureDockerHost(host)))),
  });

export const box = () =>
  makeRunnerPlugin({
    name: 'box',
    env: ['AGENTGRAPH_SANDBOX_URL'],
    runner: ({ env, data }) =>
      env.AGENTGRAPH_SANDBOX_URL
        ? boxRunner({ url: Redacted.value(env.AGENTGRAPH_SANDBOX_URL), data })
        : Layer.effect(
            Runner,
            Effect.fail(new SandboxError({ reason: 'infra', detail: 'the box runner needs AGENTGRAPH_SANDBOX_URL' }))
          ),
  });
