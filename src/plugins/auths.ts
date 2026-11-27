import { isSameSecret } from '../hash.ts';
import { Redacted } from 'effect';
import { type AuthRequest, type AuthResult, makePlugin, type PluginContext } from '../plugin.ts';

const loginPath = '/auth/login';

const makeSecretCheck =
  (name: string, variable: string, inUrl: boolean) =>
  ({ env }: PluginContext) => {
    if (!env[variable]) throw new Error(`auth ${name} needs ${variable}`);
    const secret = Redacted.value(env[variable]);
    return ({ url, form }: AuthRequest): AuthResult => {
      const given = form?.get('secret') ?? (inUrl && url.pathname === loginPath ? url.searchParams.get('token') : null);
      if (given === null) return { kind: 'login', url: loginPath };
      return isSameSecret(given, secret) ? { kind: 'user', user: name } : { kind: 'refuse', why: `wrong ${name}` };
    };
  };

export const none = () => makePlugin({ name: 'none', auth: () => () => ({ kind: 'user', user: 'anyone' }) });

export const token = () =>
  makePlugin({
    name: 'token',
    env: ['AGENTGRAPH_STUDIO_TOKEN'],
    auth: makeSecretCheck('token', 'AGENTGRAPH_STUDIO_TOKEN', true),
  });

export const password = () =>
  makePlugin({
    name: 'password',
    env: ['AGENTGRAPH_STUDIO_PASSWORD'],
    auth: makeSecretCheck('password', 'AGENTGRAPH_STUDIO_PASSWORD', false),
  });
