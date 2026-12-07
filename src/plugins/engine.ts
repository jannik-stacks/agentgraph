import { Record } from 'effect';
import type { RequestHook } from '../define.ts';
import { engine, readDigest } from '../requests.ts';

export const engineRequests = Record.mapKeys(
  Record.map(engine, request => ({
    digest: readDigest(request),
    hook: async (...args: Parameters<RequestHook>) =>
      (await import('../engine.ts')).engineHandles[request._tag]!.hook(...args),
  })),
  name => engine[name]._tag
);
