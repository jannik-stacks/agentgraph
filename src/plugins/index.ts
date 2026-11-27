import { extname } from 'node:path';
import { makeRemotePlugin } from '../plugin.ts';
import boardManifest from './board.json' with { type: 'json' };
import eyesManifest from './eyes.json' with { type: 'json' };
import limitsManifest from './limits.json' with { type: 'json' };

export { none, password, token } from './auths.ts';
export { comments } from './comments.ts';
export { defaults } from './defaults.ts';
export { folder } from './folder.ts';
export { github } from './github.ts';
export { box, local } from './runners.ts';

const serveShipped = (manifest: { name: string }) => () =>
  makeRemotePlugin({ manifest, spawn: new URL(`./${manifest.name}${extname(import.meta.filename)}`, import.meta.url) });

export const board = serveShipped(boardManifest);
export const eyes = serveShipped(eyesManifest);
export const limits = serveShipped(limitsManifest);
