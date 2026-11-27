import { extname } from 'node:path';
import { servePlugin } from '../remote-plugin.ts';
import board from './board.json' with { type: 'json' };
import eyes from './eyes.json' with { type: 'json' };
import limits from './limits.json' with { type: 'json' };

export { none, password, token } from './auths.ts';
export { comments } from './comments.ts';
export { defaults } from './defaults.ts';
export { folder } from './folder.ts';
export { github } from './github.ts';
export { box, local } from './runners.ts';

const serveShipped = (manifest: { name: string }) => () =>
  servePlugin({ manifest, spawn: new URL(`./${manifest.name}${extname(import.meta.filename)}`, import.meta.url) });

export const plugins = { board: serveShipped(board), eyes: serveShipped(eyes), limits: serveShipped(limits) };
