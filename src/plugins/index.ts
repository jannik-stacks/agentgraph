import { extname } from 'node:path';
import type { JsonValue } from '../meta.ts';
import { makeRemotePlugin } from '../plugin.ts';
import type boardPlugin from './board.ts';
import type eyesPlugin from './eyes.ts';
import type limitsPlugin from './limits.ts';
import type schedulePlugin from './schedule.ts';
import boardManifest from './board.json' with { type: 'json' };
import eyesManifest from './eyes.json' with { type: 'json' };
import limitsManifest from './limits.json' with { type: 'json' };
import scheduleManifest from './schedule.json' with { type: 'json' };

import { comments } from './comments.ts';
import { defaults } from './defaults.ts';
import { folder } from './folder.ts';
import { github } from './github.ts';

export { none, password, token } from './auths.ts';
export { comments, defaults, folder, github };
export { box, local } from './runners.ts';

const serveShipped =
  <F extends (args?: never) => unknown>(manifest: { name: string }) =>
  (args?: Parameters<F>[0] & JsonValue) =>
    makeRemotePlugin({
      manifest,
      spawn: new URL(`./${manifest.name}${extname(import.meta.filename)}`, import.meta.url),
      ...(args !== undefined && { args }),
    });

export const board = serveShipped<typeof boardPlugin>(boardManifest);
export const eyes = serveShipped<typeof eyesPlugin>(eyesManifest);
export const limits = serveShipped<typeof limitsPlugin>(limitsManifest);
export const schedule = serveShipped<typeof schedulePlugin>(scheduleManifest);

export const findShippedClaims = (key: string) =>
  [github(), folder(), comments(), defaults(), schedule()].flatMap(p =>
    Object.hasOwn(p.triggers ?? {}, key) ? [p.name] : []
  );
