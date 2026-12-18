import { CheckLogin, makeHandler, definePlugin } from '@jannik-stacks/agi/plugins';
import { Schema } from 'effect';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const settings = Schema.Struct({
  team: Schema.String,
  audience: Schema.String,
  domains: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
});

export const cloudflareAccess = (options: typeof settings.Encoded) => {
  const { team, audience, domains } = Schema.decodeUnknownSync(settings)(options);
  const issuer = new URL(team).origin;
  const keys = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', issuer));
  return definePlugin({
    name: 'cloudflare-access',
    handlers: makeHandler(CheckLogin, async ({ headers }) => {
      const assertion = headers['cf-access-jwt-assertion'];
      if (typeof assertion !== 'string') return { kind: 'refuse' as const, why: 'open the studio through Cloudflare Access' };
      const verified = await jwtVerify(assertion, keys, { issuer, audience, algorithms: ['RS256'] }).catch(
        () => undefined
      );
      const email = verified?.payload.email;
      if (typeof email !== 'string') return { kind: 'refuse' as const, why: 'the Cloudflare Access token does not verify' };
      const domain = email.split('@').at(-1)!.toLowerCase();
      return domains.some(allowed => domain === allowed || domain.endsWith(`.${allowed}`))
        ? { kind: 'user' as const, user: email }
        : { kind: 'refuse' as const, why: `${email} is not on an allowed domain` };
    }),
  });
};
