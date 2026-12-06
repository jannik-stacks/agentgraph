import { isSameSecret } from '../hash.ts';
import { Redacted } from 'effect';
import { CheckLogin, makeHandler, definePlugin } from '../plugin.ts';

const loginPath = '/auth/login';

const makeSecretCheck = (name: string, variable: string, inUrl: boolean) =>
  makeHandler(CheckLogin, async ({ url: href, form }, { env }) => {
    if (!env[variable]) throw new Error(`auth ${name} needs ${variable}`);
    const url = new URL(href);
    const given = form?.secret ?? (inUrl && url.pathname === loginPath ? url.searchParams.get('token') : null);
    if (given === null) return { kind: 'login' as const, url: loginPath };
    return isSameSecret(given, Redacted.value(env[variable]))
      ? { kind: 'user' as const, user: name }
      : { kind: 'refuse' as const, why: `wrong ${name}` };
  });

export const none = () =>
  definePlugin({
    name: 'none',
    handlers: makeHandler(CheckLogin, async () => ({ kind: 'user' as const, user: 'anyone' })),
  });

export const token = () =>
  definePlugin({
    name: 'token',
    env: ['AGENTGRAPH_STUDIO_TOKEN'],
    handlers: makeSecretCheck('token', 'AGENTGRAPH_STUDIO_TOKEN', true),
  });

export const password = () =>
  definePlugin({
    name: 'password',
    env: ['AGENTGRAPH_STUDIO_PASSWORD'],
    handlers: makeSecretCheck('password', 'AGENTGRAPH_STUDIO_PASSWORD', false),
  });
