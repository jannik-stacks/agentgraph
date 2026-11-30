import { extname } from 'node:path';
import { makeRemotePlugin } from '../plugin.ts';
import boardManifest from './board.json' with { type: 'json' };
import eyesManifest from './eyes.json' with { type: 'json' };
import limitsManifest from './limits.json' with { type: 'json' };
import scheduleManifest from './schedule.json' with { type: 'json' };

export { none, password, token } from './auths.ts';
export { comments } from './comments.ts';
export { defaults } from './defaults.ts';
export { folder } from './folder.ts';
export { github } from './github.ts';
export { box, local } from './runners.ts';

type ShippedManifest = { name: string; settings?: unknown; claims?: readonly { at: string; key: string }[] };

const serveShipped =
  (manifest: ShippedManifest) =>
  (...args: never[]) => {
    const keys = [
      ...(manifest.settings ? [`plugins.${manifest.name}`] : []),
      ...(manifest.claims ?? []).flatMap(({ at, key }) => (at === 'settings' ? [key] : [])),
    ];
    if (args.length)
      throw new Error(`${manifest.name}() takes no arguments; set ${keys.join(' or ')} in settings.yaml`);
    return makeRemotePlugin({
      manifest,
      spawn: new URL(`./${manifest.name}${extname(import.meta.filename)}`, import.meta.url),
    });
  };

export const board = serveShipped(boardManifest);
export const eyes = serveShipped(eyesManifest);
export const limits = serveShipped(limitsManifest);
export const schedule = serveShipped(scheduleManifest);
